import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  GLOBAL_CONFIG_FILE_NAME,
  LOG_DIR_NAME,
  OMP_GLOBAL_DATA_DIR_NAME,
  OMP_LOG_EXTENSION,
  OMP_PROJECT_DIR,
  DEFAULT_PI_AGENT_DIR,
  PI_PROJECT_DIR,
  piGlobalSettingsPaths,
  piLegacyGlobalSettingsPath,
} from "./constants.ts";

export type ConfigRuntime = "pi" | "omp";

/** Where one runtime keeps automode configuration and logs. */
export type ConfigLocations = {
  runtime: ConfigRuntime;
  /** Agent directory reported by omp. Undefined under Pi. */
  agentDir?: string;
  /** Global config path for new installs and the destination of migrations. */
  globalConfigPath: string;
  /** Older global config paths, newest first. They are migrated to `globalConfigPath`. */
  legacyGlobalConfigPaths: string[];
  /** Project config directories relative to the project root, most preferred first. */
  projectConfigDirs: string[];
  /** Log root for sessions without a session directory. Undefined selects the Pi default. */
  logRoot?: string;
  /** Log file extension. Undefined selects the Pi default. */
  logExtension?: string;
};

/** Pi locations below the effective Pi agent directory, resolved at call time. */
export function piConfigLocations(): ConfigLocations {
  return {
    runtime: "pi",
    globalConfigPath: piGlobalSettingsPaths()[0] ?? "",
    legacyGlobalConfigPaths: [piLegacyGlobalSettingsPath()],
    projectConfigDirs: [PI_PROJECT_DIR],
  };
}

/** Build omp locations below an agent directory. */
export function ompConfigLocations(agentDir: string): ConfigLocations {
  const dataDir = join(agentDir, OMP_GLOBAL_DATA_DIR_NAME);
  const globalConfigPath = join(dataDir, GLOBAL_CONFIG_FILE_NAME);
  return {
    runtime: "omp",
    agentDir,
    globalConfigPath,
    // Pi's own files, from before the move to omp. Always the default Pi
    // agent directory: `PI_CODING_AGENT_DIR` and `getAgentDir()` describe the
    // running host here, not a Pi install.
    legacyGlobalConfigPaths: [
      ...piGlobalSettingsPaths(DEFAULT_PI_AGENT_DIR),
      piLegacyGlobalSettingsPath(DEFAULT_PI_AGENT_DIR),
    ].filter((path) => path !== globalConfigPath),
    projectConfigDirs: [OMP_PROJECT_DIR, PI_PROJECT_DIR],
    logRoot: join(dataDir, LOG_DIR_NAME),
    // OMP's Agent Hub lists every `*.jsonl` in a session's directory as a subagent.
    logExtension: OMP_LOG_EXTENSION,
  };
}

/**
 * Pick config locations for the host runtime. omp exposes its package
 * namespace as `pi.pi`; `getAgentDir()` honours profiles and `PI_CONFIG_DIR`.
 * Any other host, and an omp host whose `getAgentDir()` is unusable, gets the
 * Pi locations.
 */
export function resolveConfigLocations(host: unknown): ConfigLocations {
  const getAgentDir = (host as { pi?: { getAgentDir?: unknown } } | undefined)
    ?.pi?.getAgentDir;
  if (typeof getAgentDir !== "function") {
    return piConfigLocations();
  }
  try {
    const agentDir: unknown = getAgentDir();
    if (typeof agentDir !== "string" || !isAbsolute(agentDir)) {
      return piConfigLocations();
    }
    return ompConfigLocations(resolve(agentDir));
  } catch {
    return piConfigLocations();
  }
}

/** The legacy global config to migrate: the first one that exists, else the newest. */
export function selectLegacyGlobalConfigPath(
  locations: ConfigLocations,
): string {
  return locations.legacyGlobalConfigPaths.find((path) => existsSync(path)) ??
    locations.legacyGlobalConfigPaths[0] ??
    piLegacyGlobalSettingsPath();
}
