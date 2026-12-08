import { assertBudget, mergeFiles, status, totals } from './coverage.ts';
import type { Files, FlagFiles, Line } from './coverage.ts';
import { carriesForward, gate, matches } from './config.ts';
import type { Conclusion, Config, Gate } from './config.ts';

/** A run of changed lines: new lines [newStart, newEnd) replace old lines [oldStart, oldEnd). */
export type Segment = { oldStart: number; oldEnd: number; newStart: number; newEnd: number };
export type Change = { oldPath?: string; lines: Set<number>; deleted?: boolean; segments?: Segment[] };
export type Diff = Map<string, Change>;
export type Check = { name: string; conclusion: Conclusion; message: string };
export type Annotation = {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: 'warning' | 'failure';
  message: string;
};

/** Filters a coverage map by repository path without changing its line counts. */
export function view(files: Files, globs: string[]): Files {
  const include = matches(globs);
  return new Map([...files].filter(([path]) => include(path)));
}

/** Merges the requested coverage flags into a single view without modifying the input maps. */
function union(byFlag: FlagFiles, flags: string[] = []): Files {
  const result: Files = new Map();
  for (const [flag, files] of byFlag) {
    if (!flags.length || flags.includes(flag)) mergeFiles(result, files);
  }
  return result;
}

/** Selects only measured lines that changed on the new side of the diff. */
function patchFiles(files: Files, diff: Diff): Files {
  const result: Files = new Map();
  for (const [path, change] of diff) {
    if (change.deleted) continue;
    const lines = new Map([...(files.get(path) ?? [])].filter(([line]) => change.lines.has(line)));
    if (lines.size) result.set(path, lines);
  }
  return result;
}

/** Collects file paths for the selected carried flags without merging their line numbers. */
function carriedPaths(byFlag: FlagFiles, flags: string[] = []): Set<string> {
  const paths = new Set<string>();
  for (const [flag, files] of byFlag) {
    if (!flags.length || flags.includes(flag)) for (const path of files.keys()) paths.add(path);
  }
  return paths;
}

/** Counts modified files whose only coverage uses baseline line numbers. */
function stalePatchCount(
  fresh: Files,
  carried: Set<string>,
  diff: Diff,
  paths: string[],
  component: string[],
) {
  const inRule = matches(paths);
  const inComponent = matches(component);
  let count = 0;
  for (const [path, change] of diff) {
    if (change.deleted || !change.lines.size || !inRule(path) || !inComponent(path)) continue;
    if (!fresh.has(path) && (carried.has(path) || carried.has(change.oldPath ?? path))) count++;
  }
  return count;
}

/** Resolves automatic targets against the baseline for project checks. */
function minimumCoverage(rule: Gate, kind: 'project' | 'patch', baseline: Files | undefined): number {
  const target =
    rule.target !== 'auto' ? rule.target : kind === 'project' && baseline ? totals(baseline).percent : 100;
  return Math.max(0, target - rule.threshold);
}

/** Lists flag names for check messages, which GitHub renders as plain text. */
export function flagList(names: string[]): string {
  return names.join(', ');
}

/** Explains a gate that cannot be measured because its required or selected uploads are absent. */
function unavailable(
  hasUploads: boolean,
  absent: string[],
  config: Config,
  message: string,
): [Conclusion, string] | undefined {
  if (absent.length)
    return ['failure', `Incomplete: required flag(s) ${flagList(absent)} did not report for this attempt.`];
  if (!hasUploads) return [config.uploads ? 'failure' : 'neutral', message];
}

/** Explains why a project check has no current measurement or automatic target. */
function projectMeasurement(
  total: number,
  onlyEmpty: boolean,
  rule: Gate,
  baseline: Files | undefined,
  config: Config,
): [Conclusion, string] | undefined {
  if (!total) {
    return onlyEmpty
      ? ['neutral', 'No coverable lines.']
      : ['failure', 'No coverable lines matched this check’s paths and flags.'];
  }
  if (rule.target !== 'auto') return;
  if (!baseline) return [config.baseline.required ? 'failure' : rule.noBaseline, 'No baseline available.'];
  if (!baseline.size) return ['neutral', 'No coverable lines in the baseline.'];
}

/** Evaluates one coverage gate, including no-upload, no-baseline, and incomplete-diff cases. */
function check(
  rule: Gate,
  measured: Files,
  baseline: Files | undefined,
  config: Config,
  kind: 'project' | 'patch',
  {
    hasUploads,
    completeDiff,
    absent,
    staleFiles,
    noCoverageMessage,
    onlyEmpty,
  }: {
    onlyEmpty: boolean;
    hasUploads: boolean;
    completeDiff: boolean;
    absent: string[];
    staleFiles: number;
    noCoverageMessage: string;
  },
): Check {
  const make = (conclusion: Conclusion, message: string) => ({
    name: rule.name,
    conclusion: rule.informational ? ('neutral' as const) : conclusion,
    message,
  });
  const missing = unavailable(hasUploads, absent, config, noCoverageMessage);
  if (missing) return make(...missing);
  if (kind === 'patch' && !completeDiff) return make('failure', 'The complete PR diff was unavailable.');
  if (staleFiles)
    return make(
      'failure',
      `${staleFiles} changed file(s) are only measured by carried-forward coverage. Run their test jobs and upload fresh coverage.`,
    );
  const actual = totals(measured);
  if (kind === 'patch' && !actual.total) return make('success', 'No coverable lines changed.');
  const unavailableProject = projectMeasurement(actual.total, onlyEmpty, rule, baseline, config);
  if (kind === 'project' && unavailableProject) return make(...unavailableProject);
  // A patch has no earlier equivalent, so an explicit auto target means full coverage.
  const minimum = minimumCoverage(rule, kind, baseline);
  return make(
    actual.percent >= minimum ? 'success' : 'failure',
    `${formatPercent(actual.percent, config)} coverage, minimum ${formatPercent(minimum, config)}.`,
  );
}

/** Formats a percentage using the repository’s configured rounding and precision. */
export function formatPercent(value: number, config: Config): string {
  const scale = 10 ** config.precision;
  const round = { down: Math.floor, up: Math.ceil, nearest: Math.round }[config.round];
  const scaled = value * scale;
  const stabilized = Math.abs(scaled - Math.round(scaled)) < 1e-8 ? Math.round(scaled) : scaled;
  return `${(round(stabilized) / scale).toFixed(config.precision)}%`;
}

/** Applies path filters to both snapshots and fills eligible missing flags from the baseline. */
function prepareFlags(uploads: FlagFiles, baseline: FlagFiles | undefined, config: Config) {
  const ignored = matches(config.ignore, false);
  const filter = (files: Files, paths: string[]) =>
    new Map([...view(files, paths)].filter(([path, lines]) => lines.size && !ignored(path)));
  const freshFlags: FlagFiles = new Map();
  const baselineFlags: FlagFiles = new Map();
  const carriedFlags: FlagFiles = new Map();
  const missing: string[] = [];
  const noData: string[] = [];
  for (const [name, files] of uploads)
    freshFlags.set(name, filter(files, config.flags.get(name)?.paths ?? []));
  for (const [name, files] of baseline ?? [])
    baselineFlags.set(name, filter(files, config.flags.get(name)?.paths ?? []));
  const expected = new Set([
    ...config.flags.keys(),
    ...(config.defaultCarryforward ? baselineFlags.keys() : []),
  ]);
  for (const name of [...expected].filter((name) => !freshFlags.has(name))) {
    const flag = config.flags.get(name);
    const carryforward = flag?.carryforward ?? config.defaultCarryforward;
    const previous = baselineFlags.get(name);
    if (carryforward && previous?.size) {
      carriedFlags.set(name, previous);
      continue;
    }
    missing.push(name);
    if (carryforward && baseline && !flag?.required) noData.push(name);
  }
  const flags = new Map([...freshFlags, ...carriedFlags]);
  assertBudget(flags.values());
  // Carried-forward coverage satisfies a required flag; only a flag with no data makes the run incomplete.
  const incomplete = missing.filter((name) => config.flags.get(name)?.required);
  return { flags, freshFlags, carriedFlags, baselineFlags, missing, noData, incomplete };
}

/** Explains an empty run, including how to seed a baseline when carryforward was enabled. */
function emptyRunMessage(uploads: FlagFiles, baseline: FlagFiles | undefined, config: Config) {
  return !uploads.size && !baseline && carriesForward(config)
    ? 'No coverage uploads or verified baseline available to carry forward. A default-branch run must publish a baseline first.'
    : 'No coverage uploads found for this attempt.';
}

/** Describes measured patches and compares renamed files to their previous paths. */
function changedFiles(diff: Diff, files: Files, patch: Files, previous: Files | undefined) {
  return [...diff]
    .map(([path, change]) => {
      const current = files.get(path);
      const before = previous?.get(change.oldPath ?? path);
      const currentPatch = patch.get(path);
      return {
        path,
        patch: currentPatch ? totals(new Map([[path, currentPatch]])) : undefined,
        delta: current && before ? filePercent(path, current) - filePercent(path, before) : undefined,
        uncovered: currentPatch
          ? [...currentPatch]
              .filter(([, line]) => status(line) !== 'hit')
              .map(([n]) => n)
              .sort((a, b) => a - b)
          : [],
      };
    })
    .filter((row) => row.patch || row.delta !== undefined);
}

/** Finds coverage changes in files that are outside the PR diff. */
function indirectChanges(diff: Diff, files: Files, previous: Files | undefined) {
  const indirect = [];
  const renamed = new Set([...diff.values()].map((value) => value.oldPath));
  if (previous) {
    for (const [path, before] of previous) {
      const current = files.get(path);
      if (!current || diff.has(path) || renamed.has(path)) continue;
      const change = filePercent(path, current) - filePercent(path, before);
      if (change !== 0) indirect.push({ path, delta: change });
    }
  }
  return indirect;
}

/** Evaluates project, patch, flag, and component checks against their selected coverage. */
function coverageChecks(
  {
    flags,
    freshFlags,
    carriedFlags,
  }: Pick<ReturnType<typeof prepareFlags>, 'flags' | 'freshFlags' | 'carriedFlags'>,
  emptyFlags: ReadonlySet<string>,
  baselineFlags: FlagFiles | undefined,
  diff: Diff,
  config: Config,
  {
    hasUploads,
    completeDiff,
    hasPatch,
    hasIndirectChanges,
    incomplete,
    noCoverageMessage,
  }: {
    hasUploads: boolean;
    completeDiff: boolean;
    hasPatch: boolean;
    hasIndirectChanges: boolean;
    incomplete: string[];
    noCoverageMessage: string;
  },
) {
  const evaluate = (rule: Gate, kind: 'project' | 'patch', componentPaths: string[] = []) => {
    const selection = view(
      view(union(kind === 'patch' ? freshFlags : flags, rule.flags), rule.paths),
      componentPaths,
    );
    const prior = baselineFlags
      ? view(view(union(baselineFlags, rule.flags), rule.paths), componentPaths)
      : undefined;
    const selectedFlags = rule.flags.length
      ? rule.flags.filter((name) => flags.has(name))
      : [...flags.keys()];
    const onlyEmpty = selectedFlags.length > 0 && selectedFlags.every((name) => emptyFlags.has(name));
    const hasSelectedUploads = hasUploads && (!rule.flags.length || selectedFlags.length > 0);
    // A gate without a flag filter measures every suite, so any missing required suite makes it incomplete.
    const absent = incomplete.filter((name) => !rule.flags.length || rule.flags.includes(name));
    const staleFiles =
      kind === 'patch'
        ? stalePatchCount(selection, carriedPaths(carriedFlags, rule.flags), diff, rule.paths, componentPaths)
        : 0;
    return check(rule, kind === 'patch' ? patchFiles(selection, diff) : selection, prior, config, kind, {
      hasUploads: hasSelectedUploads,
      onlyEmpty,
      completeDiff,
      absent,
      staleFiles,
      noCoverageMessage,
    });
  };
  const projectChecks = config.project.map((rule) => evaluate(rule, 'project'));
  const primary = projectChecks.find((result) => result.name === 'project');
  const defaultRule = config.project.find((rule) => rule.name === 'project');
  if (config.indirectFail && primary && hasIndirectChanges && hasUploads && !incomplete.length) {
    primary.conclusion = defaultRule?.informational ? 'neutral' : 'failure';
    primary.message += ' Coverage changed in files outside the diff.';
  }
  const patchChecks = hasPatch ? config.patch.map((rule) => evaluate(rule, 'patch')) : [];
  const flagChecks = [...config.flags]
    .filter(([, flag]) => flag.status)
    .map(([name]) => evaluate({ ...gate(`flag/${name}`, {}, 'project'), flags: [name] }, 'project'));
  const componentChecks = config.components.flatMap((component) =>
    component.gates
      .filter((rule) => hasPatch || rule.type !== 'patch')
      .map((rule) => evaluate(rule, rule.type, component.paths)),
  );
  return [...projectChecks, ...patchChecks, ...flagChecks, ...componentChecks];
}

/** Builds a bounded list of annotations for the default patch check. */
function annotatePatch(patch: Files, patchGate: Check | undefined, maximum: number): Annotation[] {
  const annotations: Annotation[] = [];
  if (!patchGate) return annotations;
  const annotation_level = patchGate.conclusion === 'failure' ? 'failure' : 'warning';
  for (const [path, lines] of patch) {
    for (const [number, line] of lines) {
      const kind = status(line);
      if (kind === 'hit' || annotations.length >= maximum) continue;
      annotations.push({
        path,
        start_line: number,
        end_line: number,
        annotation_level,
        message:
          kind === 'partial' ? 'Changed line has incomplete branch coverage.' : 'Changed line is uncovered.',
      });
    }
  }
  return annotations;
}

/** Builds the project, patch, and component results, including baseline deltas and line annotations. */
export function compute(
  uploads: FlagFiles,
  diff: Diff,
  config: Config,
  baseline?: FlagFiles,
  completeDiff = true,
  hasPatch = true,
  emptyFlags: ReadonlySet<string> = new Set(),
) {
  const prepared = prepareFlags(uploads, baseline, config);
  const { flags, freshFlags, carriedFlags, baselineFlags, missing, noData, incomplete } = prepared;
  const fresh = union(freshFlags);
  const files = carriedFlags.size ? union(flags) : fresh;
  const previous = baseline ? union(baselineFlags) : undefined;
  const ignored = matches(config.ignore, false);
  const patchDiff = new Map([...diff].filter(([path]) => !ignored(path)));
  const patch = patchFiles(fresh, patchDiff);
  const staleFiles = stalePatchCount(fresh, carriedPaths(carriedFlags), patchDiff, [], []);
  const project = totals(files);
  const oldProject = previous ? totals(previous) : undefined;
  const delta = oldProject?.total && project.total ? project.percent - oldProject.percent : undefined;
  const changed = changedFiles(diff, files, patch, previous);
  const indirect = indirectChanges(diff, files, previous);
  const carriedOnly = !uploads.size && carriedFlags.size > 0 && missing.length === noData.length;
  const hasCoverage = uploads.size > 0 || carriedOnly;
  const noCoverageMessage = emptyRunMessage(uploads, baseline, config);
  const checks = coverageChecks(
    prepared,
    emptyFlags,
    baseline ? baselineFlags : undefined,
    patchDiff,
    config,
    {
      hasUploads: hasCoverage,
      noCoverageMessage,
      completeDiff,
      hasPatch,
      hasIndirectChanges: indirect.length > 0,
      incomplete,
    },
  );
  const patchTotal = totals(patch);
  const patchGate = config.annotations.enabled ? checks.find((result) => result.name === 'patch') : undefined;
  const annotations = annotatePatch(patch, patchGate, config.annotations.max);
  return {
    files,
    flags,
    carried: [...carriedFlags.keys()],
    emptyFlags,
    missing,
    noData,
    incomplete,
    hasCoverage,
    carriedOnly,
    noCoverageMessage,
    staleFiles,
    project,
    delta,
    patch: patchTotal,
    changed,
    indirect,
    annotations,
    omittedAnnotations: patchGate ? patchTotal.total - patchTotal.hit - annotations.length : 0,
    checks,
    flagTotals: new Map([...flags].map(([name, data]) => [name, totals(data)])),
    flagPatch: new Map([...freshFlags].map(([name, data]) => [name, totals(patchFiles(data, diff))])),
    componentTotals: new Map(
      config.components.map((component) => [
        component.id,
        {
          name: component.name,
          project: totals(view(files, component.paths)),
          patch: totals(view(patch, component.paths)),
        },
      ]),
    ),
  };
}

/** Computes the fully covered percentage for a single file. */
function filePercent(path: string, lines: Map<number, Line>): number {
  return totals(new Map([[path, lines]])).percent;
}

export type Report = ReturnType<typeof compute>;
