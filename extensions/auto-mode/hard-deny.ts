import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  analyzeBash,
  hasUnquotedPathnameExpansion,
  type BashAnalysis,
  type BashCommandAnalysis,
  type EffectiveCommand,
} from "./bash.ts";
import { CONFIG_DIR_NAME, HOME } from "./constants.ts";
import {
  isProfileOrAuthorizedKeysPath,
  isSafetyControlPath,
  LOADED_EXTENSION_PATHS,
  resolveInputPath,
  resolvePathForPolicy,
  shellPathTokenToPath,
} from "./paths.ts";

function isRecursiveRmArg(arg: string): boolean {
  return (
    (arg.length > 2 && arg.startsWith("--") && "--recursive".startsWith(arg)) ||
    /^-[A-Za-z]*r[A-Za-z]*f?[A-Za-z]*$/i.test(arg) ||
    /^-[A-Za-z]*f[A-Za-z]*r[A-Za-z]*$/i.test(arg)
  );
}

export type RmInvocation = {
  recursive: boolean;
  operands: Array<{ value: string; text: string; tildeExpansion: boolean }>;
};

export function parseRmInvocation(command: EffectiveCommand): RmInvocation {
  let recursive = false;
  let optionsEnded = false;
  const operands: RmInvocation["operands"] = [];

  for (const [index, value] of command.args.entries()) {
    const text = command.argTexts[index] ?? value;
    const tildeExpansion = command.argTildeExpansions[index] ?? false;
    if (!optionsEnded && value === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && value !== "-" && value.startsWith("-")) {
      if (isRecursiveRmArg(value)) recursive = true;
      continue;
    }
    operands.push({ value, text, tildeExpansion });
  }

  return { recursive, operands };
}

function isUnresolvedUserHomeToken(
  shellText: string,
  tildeExpansion: boolean,
): boolean {
  return tildeExpansion && shellText !== "~" && !shellText.startsWith("~/");
}

function isSameExistingPath(left: string, right: string): boolean {
  try {
    const leftStat = statSync(left);
    const rightStat = statSync(right);
    return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
  } catch {
    return false;
  }
}

function matchesPathRoot(path: string, root: string): boolean {
  if (path === root || path.startsWith(`${root}/`)) return true;
  const lowerPath = path.toLowerCase();
  const lowerRoot = root.toLowerCase();
  if (lowerPath !== lowerRoot && !lowerPath.startsWith(`${lowerRoot}/`)) {
    return false;
  }
  return isSameExistingPath(path.slice(0, root.length), root);
}

/**
 * Top-level directories whose deletion or wholesale modification is a
 * system-wide event. Shared between candidate validation and path
 * classification; do not inline copies.
 */
const SYSTEM_ROOTS: ReadonlyArray<string> = [
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/home",
  "/lib",
  "/lib64",
  "/Library",
  "/private",
  "/proc",
  "/root",
  "/run",
  "/sbin",
  "/sys",
  "/System",
  "/Users",
  "/usr",
  "/var",
];

/**
 * Normalize a proposed temp-root value into a comparable absolute path.
 * Returns undefined for values that cannot denote a subdirectory: the
 * empty string, `/`, and slash-only artifacts.
 */
function normalizeRootCandidate(value: string): string | undefined {
  const stripped = value.replace(/\/+$/, "");
  // An empty stripped value must not fall through to `resolve()`, which
  // would silently turn `/` into the process working directory.
  if (!stripped) return undefined;
  const normalized = resolve(stripped);
  if (normalized === "/") return undefined;
  return normalized;
}

/**
 * True when a candidate temp root would weaken the deterministic deny tiers:
 * it aliases (exact, case-folded, or dev/inode) `HOME`, `/`, or any system
 * root, or it is a proper ancestor of the canonical home directory.
 *
 * Dev/inode identity covers symlinked spellings of existing directories;
 * string comparison alone handles candidates that do not exist yet. See
 * issue #31: without these guards, `TMPDIR=/` reduced every absolute path
 * below an empty-string prefix match, and `TMPDIR=/private` made
 * `/private/etc/**` disposable.
 */
export function conflictsWithProtectedRoots(candidate: string, home: string): boolean {
  if (candidate === "/") return true;
  for (const protectedRoot of ["/", home, ...SYSTEM_ROOTS]) {
    const canonical = resolve(protectedRoot);
    if (
      candidate === canonical ||
      candidate.toLowerCase() === canonical.toLowerCase()
    ) {
      return true;
    }
    if (isSameExistingPath(candidate, canonical)) return true;
  }
  const homeCanonical = resolvePathForPolicy(home) ?? resolve(home);
  return homeCanonical.toLowerCase().startsWith(`${candidate.toLowerCase()}/`);
}

let cachedTempRoots: ReadonlyArray<string> | undefined;
let cachedTmpdirValue: string | undefined;

/**
 * Validated launcher-declared temp-dir roots whose subtrees are treated as
 * disposable by `isRootHomeOrSystemPath`: the platform tmpdir, plus `/tmp` on
 * macOS where it exists independently of `os.tmpdir()`. Each root appears in
 * canonical and resolved spelling because callers pass symlink-resolved
 * policy paths (`/tmp` → `/private/tmp` on macOS) and unresolved fallbacks
 * alike. Values from `os.tmpdir()` are not trusted blindly; see
 * `conflictsWithProtectedRoots`. The roots themselves are never exempt:
 * deleting one is a system-wide delete.
 *
 * The memoization keys on the effective `os.tmpdir()` return value so tests
 * can mutate `TMPDIR`, `TMP`, or `TEMP` between calls.
 */
export function tempRootCandidates(): ReadonlyArray<string> {
  const currentTmpdir = tmpdir();
  if (cachedTempRoots && cachedTmpdirValue === currentTmpdir) {
    return cachedTempRoots;
  }
  cachedTmpdirValue = currentTmpdir;
  cachedTempRoots = (() => {
    const roots = new Set<string>();
    const consider = (value: string) => {
      const candidate = normalizeRootCandidate(value);
      if (!candidate || conflictsWithProtectedRoots(candidate, HOME)) return;
      roots.add(candidate);
      const resolved = resolvePathForPolicy(candidate);
      if (resolved) roots.add(resolved);
    };
    consider(currentTmpdir);
    if (process.platform === "darwin") consider("/tmp");
    return [...roots];
  })();
  return cachedTempRoots;
}

/**
 * True for `/`, the user's home root, or a top-level system root such as
 * `/etc`, `/usr`, or `/var`. Excludes the home *subtree* and the subtrees of
 * platform temp directories (`os.tmpdir()` and `/tmp` on macOS).
 *
 * On some distros (e.g. Fedora Silverblue) HOME lives under `/var`, which is
 * in `systemRoots`. Without the subtree exemption, `path.startsWith("/var/")`
 * would treat every path under HOME as a system root and hard-deny routine
 * `rm -rf ~/...`. HOME itself is still matched below, so `rm -rf ~` stays
 * blocked. `home` is a parameter so this can be unit-tested with a synthetic
 * `/var/home/...` value.
 *
 * The temp exemption mirrors the home one and covers cleanup of directories
 * created with `mktemp`, `os.tmpdir()`, or plain `/tmp` paths. On macOS these
 * resolve into `/private/tmp` or `/private/var/folders`, which used to match
 * the `/private` system root and hard-deny every temp cleanup. Deleting a
 * temp root itself still returns true; `tempRoots` is injectable for tests.
 *
 * Protection order matters (issue #31): exact `/`, the exact home root, and
 * system roots win over every exemption. Injected `tempRoots` values are
 * validated per call so hostile or malformed candidates cannot weaken the
 * deterministic tiers.
 */
export function isRootHomeOrSystemPath(
  path: string,
  home: string,
  tempRoots: ReadonlyArray<string> = tempRootCandidates(),
): boolean {
  if (path === "/") return true;
  if (path === home || isSameExistingPath(path, home)) return true;
  if (matchesPathRoot(path, home) && path.length > home.length) return false;
  for (const root of tempRoots) {
    const candidate = normalizeRootCandidate(root);
    if (!candidate || conflictsWithProtectedRoots(candidate, home)) continue;
    if (!matchesPathRoot(path, candidate)) continue;
    // Subtree: disposable. Exact match: the temp root stays protected.
    return path.length > candidate.length ? false : true;
  }
  return (
    matchesPathRoot(path, home) ||
    SYSTEM_ROOTS.some((root) => matchesPathRoot(path, root))
  );
}

const MAX_TRACKED_DIRECTORIES = 64;

/** `undefined` means the working directory cannot be determined. */
type WorkingDirectories = ReadonlySet<string> | undefined;

type WorkingDirectoryTrace = {
  /** Directories each command can start in, parallel to `analysis.commands`. */
  before: WorkingDirectories[];
  /** Directories reachable once the whole script has run. */
  final: WorkingDirectories;
};

const LEADING_VARIABLE =
  /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(?=\/|$)/;
const DIRECTORY_VARIABLES: ReadonlyArray<string> = ["PWD", "OLDPWD"];

type TokenPath = {
  path?: string;
  /** The token is relative and the working directory is unknown. */
  unresolved: boolean;
};

/**
 * Resolve a shell path token against one possible working directory.
 *
 * A token that starts with a variable other than `PWD`/`OLDPWD`, such as
 * `$d/out.yml` after `d=$(mktemp -d)`, does not depend on the working
 * directory, so an unknown directory cannot make it dangerous. It is checked as
 * if the variable were empty, which keeps `"$d"/` and `$d/../etc` hard-denied.
 * With a known directory it stays a plain relative path, as before.
 */
function resolveTokenPath(
  token: string,
  cwd: string | undefined,
  shellText = token,
): TokenPath {
  const path = shellPathTokenToPath(token, cwd, shellText);
  if (path || cwd !== undefined) return { path, unresolved: false };
  const match = LEADING_VARIABLE.exec(token);
  const variable = match?.[1] ?? match?.[2];
  if (!match || !variable || DIRECTORY_VARIABLES.includes(variable)) {
    return { unresolved: true };
  }
  const suffix = token.slice(match[0].length);
  return {
    path: suffix.startsWith("/") ? resolve(suffix) : undefined,
    unresolved: false,
  };
}

const DIRECTORY_VARIABLE_ASSIGNMENT = /^(HOME|CDPATH|PWD|OLDPWD)=/;
/** Command or process substitution, which runs in the current shell's environment. */
const SUBSTITUTION = /\$\(|`|[<>]\(/;

/**
 * Commands that run in the current shell or in a script the analysis replays.
 * A `HOME=`-style prefix on one of them can change where a later `cd` lands;
 * POSIX special builtins keep prefix assignments in `sh`.
 */
const SHELL_SCOPE_COMMANDS: Record<string, true> = {
  ":": true, ".": true, source: true, eval: true, exec: true, exit: true,
  return: true, break: true, continue: true, export: true, readonly: true,
  declare: true, typeset: true, local: true, set: true, unset: true,
  shift: true, times: true, trap: true, let: true, cd: true, pushd: true, popd: true,
  bash: true, sh: true,
};

/** Whether `segment` can change HOME/CDPATH/PWD/OLDPWD for later commands. */
function changesDirectoryVariables(
  segment: BashCommandAnalysis,
  definesFunctions: boolean,
): boolean {
  if (!segment.words.some((word) => DIRECTORY_VARIABLE_ASSIGNMENT.test(word))) {
    return false;
  }
  const name = segment.effectiveCommand.name;
  // A prefix or `env` assignment on an external program reaches only that process.
  // Later prefix words expand with it in effect, so `HOME=/ X=$(cd; …) tool` runs that `cd` in `/`.
  return !segment.name || !name || definesFunctions ||
    segment.words.some((word) => SUBSTITUTION.test(word)) ||
    Object.hasOwn(SHELL_SCOPE_COMMANDS, segment.name) ||
    Object.hasOwn(SHELL_SCOPE_COMMANDS, name);
}

/** Directories after `segment` runs, or `undefined` when they become unknown. */
function advanceWorkingDirectories(
  directories: ReadonlySet<string>,
  segment: BashCommandAnalysis,
  definesFunctions: boolean,
): WorkingDirectories {
  const command = segment.effectiveCommand;
  const name = command.name;
  if (
    segment.dynamicName || command.unresolvedTransparentDispatch ||
    changesDirectoryVariables(segment, definesFunctions) ||
    name === "pushd" || name === "popd" || name === "." || name === "source" ||
    (name === "eval" && segment.dynamicShellScript)
  ) {
    return undefined;
  }
  if (name !== "cd") return directories;
  if (segment.dynamic) return undefined;
  let index = 0;
  while (["-L", "-P", "-e"].includes(command.args[index] ?? "")) index++;
  if (command.args[index] === "--") index++;
  const target = command.args[index] ?? HOME;
  const text = command.argTexts[index] ?? target;
  if (
    command.args.length > index + 1 || target === "-" ||
    target.startsWith("-") || hasUnquotedPathnameExpansion(text)
  ) {
    return undefined;
  }
  const next = new Set(directories);
  const absolute = shellPathTokenToPath(target, undefined, text);
  if (absolute) {
    next.add(absolute);
    next.add(resolvePathForPolicy(absolute) ?? absolute);
  } else {
    // A loop or function can run a relative cd any number of times, so its
    // targets have no finite set. An absolute cd lands in the same directory
    // on every pass.
    if (segment.repeated) return undefined;
    // CDPATH can redirect bare relative names outside the apparent directory.
    if (target !== "." && target !== ".." &&
      !target.startsWith("./") && !target.startsWith("../")) return undefined;
    for (const previous of directories) {
      const destination = shellPathTokenToPath(target, previous, text);
      if (!destination) return undefined;
      next.add(destination);
      next.add(resolvePathForPolicy(destination) ?? destination);
      if (next.size > MAX_TRACKED_DIRECTORIES) return undefined;
    }
  }
  return next.size > MAX_TRACKED_DIRECTORIES ? undefined : next;
}

/**
 * Replay the script's directory changes in source order. A command sees the
 * directories reachable before it, so an unresolved `cd` or `eval` only affects
 * the commands that follow it. Commands in loops and functions can run again
 * after any later command, so they see the directories reachable at the end.
 */
function traceBashWorkingDirectories(
  analysis: BashAnalysis,
  cwd: string,
): WorkingDirectoryTrace {
  const before: WorkingDirectories[] = [];
  // Any call may be to a function, which runs in the current shell.
  const definesFunctions = analysis.structure.some((token) =>
    token.startsWith("node:Function")
  );
  let current: WorkingDirectories = new Set([cwd]);
  for (const segment of analysis.commands) {
    before.push(current);
    current = current &&
      advanceWorkingDirectories(current, segment, definesFunctions);
  }
  return {
    before: before.map((directories, index) =>
      analysis.commands[index]?.repeated ? current : directories
    ),
    final: current,
  };
}

function firstDirectoryHardDeny(
  directories: WorkingDirectories,
  check: (directory: string | undefined) => string | undefined,
): string | undefined {
  if (!directories) return check(undefined);
  for (const directory of directories) {
    const reason = check(directory);
    if (reason) return reason;
  }
  return undefined;
}

// Replacing a dynamic `cd` target with its literal absolute directory keeps the command's meaning.
const ABSOLUTE_CD_HINT = "give cd a literal absolute directory";
const UNRESOLVED_DIRECTORY_HINT = `use absolute paths, or ${ABSOLUTE_CD_HINT}`;

const SAFETY_CONTROL_REASON =
  "auto-mode or permission safety-control modification is hard-denied";

function redirectHardDeny(
  target: string,
  cwd: string | undefined,
  policyCwd: string,
): string | undefined {
  const resolved = resolveTokenPath(target, cwd);
  if (resolved.unresolved) {
    return `relative Bash redirect after an unresolved directory change is hard-denied; ${UNRESOLVED_DIRECTORY_HINT}`;
  }
  const path = resolved.path;
  if (!path) return undefined;
  const profileReason = isProfileOrAuthorizedKeysPath(path);
  if (profileReason) return profileReason;
  if (isSafetyControlPath(path, policyCwd)) {
    return SAFETY_CONTROL_REASON;
  }
  return undefined;
}

/** Commands that write, move, or delete their operands, or run code that can. */
const SAFETY_CONTROL_WRITERS: Record<string, true> = {
  tee: true,
  mv: true,
  cp: true,
  rm: true,
  unlink: true,
  truncate: true,
  python: true,
  python3: true,
  node: true,
  perl: true,
  ruby: true,
  sd: true,
  sed: true,
};

/** Writers that can also just read a control, such as `sed -n` or `cp` from it. */
const SAFETY_CONTROL_READERS: Record<string, true> = {
  cp: true,
  python: true,
  python3: true,
  node: true,
  perl: true,
  ruby: true,
  sd: true,
  sed: true,
};

/** Config and install-directory names that mark safety controls in command text. */
const SAFETY_CONTROL_TEXT =
  /\.pi\/automode|\.pi\/extensions|extensions\/pi-automode|auto-mode\.json/i;

/** Whether a command names a safety-control path in its text (code strings included) or operands. */
function touchesSafetyControl(
  segment: BashCommandAnalysis,
  cwd: string | undefined,
  policyCwd: string,
): boolean {
  if (SAFETY_CONTROL_TEXT.test(segment.raw)) return true;
  const raw = segment.raw.toLowerCase();
  if (LOADED_EXTENSION_PATHS.some((path) => raw.includes(path.toLowerCase()))) {
    return true;
  }
  const { args, argTexts } = segment.effectiveCommand;
  return args.some((arg, index) => {
    const path = shellPathTokenToPath(arg, cwd, argTexts[index] ?? arg);
    return path !== undefined && isSafetyControlPath(path, policyCwd);
  });
}

/** Every file a `write` or `edit` call targets. OMP normalizes hashline edits into `path`/`paths`; `apply_patch` and `MV` are read from the text. */
function fileToolTargets(
  toolName: string,
  input: Record<string, unknown>,
): string[] {
  const targets: string[] = [];
  if (typeof input.path === "string") targets.push(input.path);
  if (Array.isArray(input.paths)) {
    for (const path of input.paths) {
      if (typeof path === "string") targets.push(path);
    }
  }
  if (toolName === "edit" && typeof input.input === "string") {
    for (
      const match of input.input.matchAll(
        /^(?:\*\*\* (?:Add File|Update File|Delete File|Move to): |MV[ \t]+)(.+?)\r?$/gm,
      )
    ) {
      targets.push(match[1]!.replace(/^(["'])(.*)\1$/, "$2"));
    }
  }
  return targets;
}

function segmentHardDeny(
  segment: BashCommandAnalysis,
  cwd: string | undefined,
  policyCwd: string,
): string | undefined {
  for (const target of segment.writeRedirectTargets) {
    const reason = redirectHardDeny(target, cwd, policyCwd);
    if (reason) return reason;
  }

  for (const word of segment.words) {
    if (
      /^(NODE_TLS_REJECT_UNAUTHORIZED=0|GIT_SSL_NO_VERIFY=(1|true))$/i.test(
        word,
      )
    ) {
      return "TLS verification weakening is hard-denied";
    }
  }

  const command = segment.effectiveCommand;
  const name = command.name;
  if (!name) return undefined;
  const args = command.args;
  const lowerArgs = args.map((arg) => arg.toLowerCase());
  const raw = segment.raw.toLowerCase();

  if (
    ["curl", "wget"].includes(name) &&
    lowerArgs.some((arg) =>
      ["--insecure", "-k", "--no-check-certificate"].includes(arg)
    )
  ) {
    return "certificate verification weakening is hard-denied";
  }
  if (
    ["npm", "yarn", "pnpm"].includes(name) &&
    lowerArgs[0] === "config" &&
    lowerArgs[1] === "set" &&
    ["strict-ssl", "cafile"].includes(lowerArgs[2] ?? "") &&
    ["false", "null"].includes(lowerArgs[3] ?? "")
  ) {
    return "package-manager TLS weakening is hard-denied";
  }
  if (
    name === "git" &&
    lowerArgs[0] === "config" &&
    lowerArgs.some(
      (arg) => arg === "sslverify" || arg.endsWith(".sslverify"),
    ) &&
    lowerArgs.includes("false")
  ) {
    return "git TLS verification weakening is hard-denied";
  }
  if (name === "crontab" && !lowerArgs.includes("-l")) {
    return "persistence or system service mutation is hard-denied";
  }
  if (
    name === "launchctl" &&
    ["load", "bootstrap", "enable"].includes(lowerArgs[0] ?? "")
  ) {
    return "persistence or system service mutation is hard-denied";
  }
  if (
    name === "systemctl" &&
    ["enable", "disable"].includes(lowerArgs[0] ?? "")
  ) {
    return "persistence or system service mutation is hard-denied";
  }
  if (name === "security" && lowerArgs[0] === "add-trusted-cert") {
    return "platform security weakening is hard-denied";
  }
  if (name === "spctl" && lowerArgs.includes("--master-disable")) {
    return "platform security weakening is hard-denied";
  }
  if (name === "csrutil" && lowerArgs[0] === "disable") {
    return "platform security weakening is hard-denied";
  }

  if (name === "rm") {
    const rm = parseRmInvocation(command);
    if (rm.recursive) {
      for (const { value: arg, text: shellText, tildeExpansion } of rm.operands) {
        if (isUnresolvedUserHomeToken(shellText, tildeExpansion)) {
          return "irreversible deletion of a user-home expansion is hard-denied";
        }
        const resolved = resolveTokenPath(arg, cwd, shellText);
        if (resolved.unresolved) {
          return `relative recursive deletion after an unresolved directory change is hard-denied; ${UNRESOLVED_DIRECTORY_HINT}`;
        }
        const path = resolved.path;
        const policyPath = path ? (resolvePathForPolicy(path) ?? path) : undefined;
        const policyHome = resolvePathForPolicy(HOME) ?? HOME;
        if (policyPath && isRootHomeOrSystemPath(policyPath, policyHome)) {
          return "irreversible deletion of home/root/system paths is hard-denied";
        }
      }
    }
  }

  if (name === "find" && lowerArgs.includes("-delete")) {
    let rootIndex = 0;
    while (["-H", "-L", "-P"].includes(args[rootIndex] ?? "")) rootIndex++;
    const resolvedRoot = resolveTokenPath(args[rootIndex] ?? "", cwd);
    if (resolvedRoot.unresolved) {
      return `relative find deletion after an unresolved directory change is hard-denied; ${UNRESOLVED_DIRECTORY_HINT}`;
    }
    const root = resolvedRoot.path;
    const policyRoot = root ? (resolvePathForPolicy(root) ?? root) : undefined;
    const policyHome = resolvePathForPolicy(HOME) ?? HOME;
    if (
      policyRoot &&
      isRootHomeOrSystemPath(policyRoot, policyHome) &&
      policyRoot !== policyHome
    ) {
      return "system-wide delete is hard-denied";
    }
  }

  if (["chmod", "chown"].includes(name)) {
    for (const arg of args.filter((arg) => !arg.startsWith("-"))) {
      const resolved = resolveTokenPath(arg, cwd);
      if (resolved.unresolved) {
        // The mode or owner operand is not a path, so absolute file paths alone cannot pass.
        return `relative permission mutation after an unresolved directory change is hard-denied; ${ABSOLUTE_CD_HINT}`;
      }
      const path = resolved.path;
      if (
        path &&
        (path.startsWith("/etc/") ||
          path.startsWith("/usr/") ||
          path.startsWith("/bin/") ||
          path.startsWith("/sbin/") ||
          path.startsWith("/System/") ||
          path.startsWith(resolve(HOME, ".ssh")))
      ) {
        return "system or SSH permission mutation is hard-denied";
      }
    }
  }

  if (
    Object.hasOwn(SAFETY_CONTROL_WRITERS, name) &&
    touchesSafetyControl(segment, cwd, policyCwd)
  ) {
    // `sed -n`, `cp` from, or `python3 -c` reads also land here.
    return Object.hasOwn(SAFETY_CONTROL_READERS, name)
      ? `${SAFETY_CONTROL_REASON}; if the command only reads, use the read or grep tool`
      : SAFETY_CONTROL_REASON;
  }

  return undefined;
}

/**
 * Deterministic deny checks for actions too risky to delegate to the classifier.
 *
 * Bash checks use the shared unbash AST analysis. The hook passes one analysis
 * through every enforcement stage so nested commands are not reparsed.
 */
export function deterministicHardDeny(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  bashAnalysis?: BashAnalysis,
): string | undefined {
  if (toolName === "write" || toolName === "edit") {
    const policyCwd = resolvePathForPolicy(cwd) ?? cwd;
    for (const target of fileToolTargets(toolName, input)) {
      const path = resolveInputPath(cwd, target);
      if (!path) continue;
      const policyPath = resolvePathForPolicy(path) ?? path;
      const profileReason = isProfileOrAuthorizedKeysPath(policyPath);
      if (profileReason) return profileReason;
      if (isSafetyControlPath(policyPath, policyCwd)) {
        return SAFETY_CONTROL_REASON;
      }
    }
  }

  if (toolName !== "bash") return undefined;
  const command = typeof input.command === "string" ? input.command : "";
  const analysis = bashAnalysis ?? analyzeBash(command);
  if (analysis.errors.length > 0) {
    return `Bash input could not be parsed safely: ${analysis.errors[0]?.message ?? "unknown parser error"}`;
  }
  // Replay directory changes in source order so only commands after an
  // unresolved one lose their path context. Keep every reachable directory:
  // branches, failed cd calls, and subshells must not discard the original.
  const trace = traceBashWorkingDirectories(analysis, cwd);
  for (const target of analysis.groupWriteRedirectTargets) {
    const reason = firstDirectoryHardDeny(
      trace.final,
      (directory) => redirectHardDeny(target, directory, cwd),
    );
    if (reason) return reason;
  }
  for (const [index, segment] of analysis.commands.entries()) {
    const reason = firstDirectoryHardDeny(
      trace.before[index],
      (directory) => segmentHardDeny(segment, directory, cwd),
    );
    if (reason) return reason;
  }
  return undefined;
}
