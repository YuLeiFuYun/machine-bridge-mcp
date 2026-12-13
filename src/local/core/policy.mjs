// @ts-check
import catalog from "../../shared/tool-catalog.json" with { type: "json" };
import contract from "../../shared/policy-contract.json" with { type: "json" };
import { expandToolGroupNames } from "../../shared/tool-groups.mjs";
import { BridgeError } from "./errors.mjs";

/** @typedef {"off" | "direct" | "shell"} ExecMode */
/**
 * @typedef {{
 *   profile: string,
 *   allowWrite: boolean,
 *   execMode: ExecMode,
 *   unrestrictedPaths: boolean,
 *   minimalEnv: boolean,
 *   exposeAbsolutePaths: boolean,
 * }} PolicyCapabilities
 */
/**
 * @typedef {PolicyCapabilities & {
 *   origin: string,
 *   revision: number,
 *   allowExec: boolean,
 * }} NormalizedPolicy
 */
/**
 * @typedef {{
 *   profile?: string,
 *   allowWrite?: boolean,
 *   execModes?: ExecMode[],
 *   unrestrictedPaths?: boolean,
 *   minimalEnv?: boolean,
 *   exposeAbsolutePaths?: boolean,
 * }} AvailabilityRequirements
 */
/** @typedef {{name: string, availability: string} & Record<string, unknown>} ToolDefinition */
/**
 * @typedef {{
 *   profile?: unknown,
 *   origin?: unknown,
 *   revision?: unknown,
 *   allowWrite?: unknown,
 *   allowExec?: unknown,
 *   execMode?: unknown,
 *   unrestrictedPaths?: unknown,
 *   minimalEnv?: unknown,
 *   exposeAbsolutePaths?: unknown,
 * }} PolicyInput
 */

export const DEFAULT_POLICY_PROFILE = String(contract.defaultProfile);

export const DEFAULT_POLICY_REVISION = Number(contract.revision);

/** @type {Readonly<Record<string, Readonly<PolicyCapabilities>>>} */
export const POLICY_PROFILES = Object.freeze(Object.fromEntries(
  Object.entries(contract.profiles).map(([name, value]) => [name, Object.freeze(/** @type {PolicyCapabilities} */ ({ ...value }))]),
));

const POLICY_PROFILE_NAMES = Object.freeze(new Set(Object.keys(POLICY_PROFILES)));

export const POLICY_ORIGINS = Object.freeze(new Set(contract.origins.map(String)));

/** @type {Readonly<Record<string, Readonly<AvailabilityRequirements>>>} */
export const POLICY_AVAILABILITY = Object.freeze(Object.fromEntries(
  Object.entries(contract.availability).map(([name, value]) => [
    name,
    Object.freeze(/** @type {AvailabilityRequirements} */ ({ ...value })),
  ]),
));

/** @type {ReadonlyArray<Readonly<ToolDefinition>>} */
const TOOLS = Object.freeze(catalog.map((tool) => Object.freeze(/** @type {ToolDefinition} */ ({ ...tool }))));

const TOOL_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

/** @param {unknown} name @param {unknown} [origin] */
export function policyProfile(name, origin = "explicit") {
  const profile = String(name || "").trim().toLowerCase();
  if (!POLICY_PROFILE_NAMES.has(profile)) throw new BridgeError("invalid_request", `unknown policy profile: ${profile}`);
  const canonical = POLICY_PROFILES[profile];
  return normalizePolicy({ ...canonical, origin, revision: DEFAULT_POLICY_REVISION });
}

/** @param {PolicyInput} [policy] @returns {Readonly<NormalizedPolicy>} */
export function normalizePolicy(policy = {}) {
  const requestedExecMode = policy.execMode;
  /** @type {ExecMode} */
  const execMode = requestedExecMode === "off" || requestedExecMode === "direct" || requestedExecMode === "shell"
    ? requestedExecMode
    : policy.allowExec === true
      ? "shell"
      : "off";
  const requestedOrigin = typeof policy.origin === "string" ? policy.origin : "";
  const origin = POLICY_ORIGINS.has(requestedOrigin) ? requestedOrigin : "custom";
  const requestedRevision = typeof policy.revision === "number" ? policy.revision : Number.NaN;
  const revision = Number.isInteger(requestedRevision) && requestedRevision > 0
    ? requestedRevision
    : DEFAULT_POLICY_REVISION;
  const rawProfile = typeof policy.profile === "string" && policy.profile ? policy.profile : "custom";
  const requestedProfile = POLICY_PROFILE_NAMES.has(rawProfile) ? rawProfile : "custom";
  /** @type {NormalizedPolicy} */
  const normalized = {
    profile: requestedProfile,
    origin,
    revision,
    allowWrite: policy.allowWrite === true,
    allowExec: execMode !== "off",
    execMode,
    unrestrictedPaths: policy.unrestrictedPaths === true,
    minimalEnv: policy.minimalEnv !== false,
    exposeAbsolutePaths: policy.exposeAbsolutePaths === true,
  };
  if (POLICY_PROFILE_NAMES.has(requestedProfile)) {
    const canonical = POLICY_PROFILES[requestedProfile];
    Object.assign(normalized, canonical, { allowExec: canonical.execMode !== "off" });
  }
  return Object.freeze(normalized);
}

/** @param {PolicyInput} left @param {PolicyInput} right @param {{profile?: string, origin?: string}} [options] */
export function intersectPolicies(left, right, options = {}) {
  const a = normalizePolicy(left);
  const b = normalizePolicy(right);
  const rank = { off: 0, direct: 1, shell: 2 };
  const execMode = rank[a.execMode] <= rank[b.execMode] ? a.execMode : b.execMode;
  const capabilities = {
    allowWrite: a.allowWrite && b.allowWrite,
    execMode,
    unrestrictedPaths: a.unrestrictedPaths && b.unrestrictedPaths,
    minimalEnv: a.minimalEnv || b.minimalEnv,
    exposeAbsolutePaths: a.exposeAbsolutePaths && b.exposeAbsolutePaths,
  };
  return Object.freeze({
    profile: typeof options.profile === "string" && options.profile
      ? options.profile
      : matchingProfile(capabilities),
    origin: typeof options.origin === "string" && options.origin ? options.origin : "custom",
    revision: Math.max(a.revision, b.revision),
    allowWrite: capabilities.allowWrite,
    allowExec: execMode !== "off",
    execMode,
    unrestrictedPaths: capabilities.unrestrictedPaths,
    minimalEnv: capabilities.minimalEnv,
    exposeAbsolutePaths: capabilities.exposeAbsolutePaths,
  });
}

/**
 * Return the canonical profile name whose capabilities exactly match, or "custom".
 * An intersection is a real policy, not an unnamed one: callers that report the
 * effective policy must not lose the named profile when the result is canonical.
 * @param {{allowWrite: boolean, execMode: ExecMode, unrestrictedPaths: boolean, minimalEnv: boolean, exposeAbsolutePaths: boolean}} capabilities
 */
export function matchingProfile(capabilities) {
  for (const [name, profile] of Object.entries(POLICY_PROFILES)) {
    if (policyCapabilitiesEqual(capabilities, profile)) return name;
  }
  return "custom";
}

/**
 * @param {{allowWrite: boolean, execMode: ExecMode, unrestrictedPaths: boolean, minimalEnv: boolean, exposeAbsolutePaths: boolean}} left
 * @param {{allowWrite: boolean, execMode: ExecMode, unrestrictedPaths: boolean, minimalEnv: boolean, exposeAbsolutePaths: boolean}} right
 */
export function policyCapabilitiesEqual(left, right) {
  return left.allowWrite === right.allowWrite
    && left.execMode === right.execMode
    && left.unrestrictedPaths === right.unrestrictedPaths
    && left.minimalEnv === right.minimalEnv
    && left.exposeAbsolutePaths === right.exposeAbsolutePaths;
}

/** @param {PolicyInput} [policy] */
export function isCanonicalFullPolicy(policy = {}) {
  return policyCapabilitiesEqual(normalizePolicy(policy), POLICY_PROFILES.full);
}

/** @param {PolicyInput} [policy] */
export function assertCanonicalFullPolicy(policy = {}) {
  const normalized = normalizePolicy(policy);
  if (normalized.profile !== "full" || !isCanonicalFullPolicy(normalized)) {
    throw new BridgeError("policy_denied", "full profile invariant failed: full must enable writes, shell execution, unrestricted paths, full parent environment, and absolute paths");
  }
  if (toolNamesForPolicy(normalized).length !== TOOLS.length) {
    throw new BridgeError("integrity_error", "full profile invariant failed: complete tool catalog is not exposed");
  }
  return normalized;
}

/** @param {PolicyInput} policy @param {unknown} availability */
export function policyAllowsAvailability(policy, availability) {
  const normalized = normalizePolicy(policy);
  const availabilityName = String(availability || "");
  if (!Object.hasOwn(POLICY_AVAILABILITY, availabilityName)) return false;
  const requirements = POLICY_AVAILABILITY[availabilityName];
  if (requirements.profile && normalized.profile !== requirements.profile) return false;
  if (requirements.allowWrite === true && normalized.allowWrite !== true) return false;
  if (Array.isArray(requirements.execModes) && !requirements.execModes.includes(normalized.execMode)) return false;
  if (typeof requirements.unrestrictedPaths === "boolean" && normalized.unrestrictedPaths !== requirements.unrestrictedPaths) return false;
  if (typeof requirements.minimalEnv === "boolean" && normalized.minimalEnv !== requirements.minimalEnv) return false;
  if (typeof requirements.exposeAbsolutePaths === "boolean" && normalized.exposeAbsolutePaths !== requirements.exposeAbsolutePaths) return false;
  return true;
}

/** @param {unknown} name */
export function toolDefinition(name) {
  return TOOL_BY_NAME.get(String(name || "")) || null;
}

/** @param {PolicyInput} policy @param {unknown} name */
export function policyAllowsTool(policy, name) {
  const tool = toolDefinition(name);
  return Boolean(tool && policyAllowsAvailability(policy, tool.availability));
}

/** @param {PolicyInput} policy @param {unknown} name */
export function assertToolAllowed(policy, name) {
  const tool = toolDefinition(name);
  if (!tool) throw new BridgeError("not_found", `unknown tool: ${String(name || "")}`);
  if (!policyAllowsAvailability(policy, tool.availability)) {
    throw new BridgeError("policy_denied", `tool is disabled by the active policy: ${tool.name}`, {
      details: { tool: tool.name, availability: tool.availability },
    });
  }
  return tool;
}

/**
 * @param {PolicyInput} [policy]
 * @param {{ toolGroups?: Iterable<string> | null, includeCore?: boolean }} [options]
 */
function policyTools(policy = {}, options = {}) {
  const normalized = normalizePolicy(policy);
  const groupAllow = expandToolGroupNames(options.toolGroups, { includeCore: options.includeCore });
  return TOOLS.filter((tool) => policyAllowsAvailability(normalized, tool.availability)
    && (!groupAllow || groupAllow.has(tool.name)));
}

/** @param {ToolDefinition} tool */
function publicDefinition({ availability, ...definition }) {
  return structuredClone(definition);
}

/** @param {PolicyInput} [policy] @param {{ toolGroups?: Iterable<string> | null, includeCore?: boolean }} [options] */
export function toolsForPolicy(policy = {}, options = {}) {
  return policyTools(policy, options).map(publicDefinition);
}

/**
 * @param {PolicyInput} [policy]
 * @param {{ toolGroups?: Iterable<string> | null, includeCore?: boolean }} [options]
 */
export function toolNamesForPolicy(policy = {}, options = {}) {
  return policyTools(policy, options).map((tool) => tool.name);
}

export function allToolNames() {
  return TOOLS.map((tool) => tool.name);
}

/**
 * @param {PolicyInput} policy
 * @param {((tool: string) => unknown) | null | undefined} provided
 */
export function createToolAuthorizer(policy, provided) {
  if (typeof provided === "function") return provided;
  const gate = new PolicyGate(policy);
  return (/** @type {string} */ tool) => gate.assert(tool);
}

export { CORE_CORNERSTONE_TOOL_NAMES, PROGRESSIVE_TOOL_GROUPS, expandToolGroupNames, findToolGroup } from "../../shared/tool-groups.mjs";

export class PolicyGate {
  /**
   * @param {PolicyInput} policy
   * @param {{ toolGroups?: Iterable<string> | null, includeCore?: boolean }} [options]
   */
  constructor(policy, options = {}) {
    this.policy = normalizePolicy(policy);
    this.allowedNames = new Set(toolNamesForPolicy(this.policy, options));
  }

  /** @param {unknown} name */
  allows(name) {
    return this.allowedNames.has(String(name || ""));
  }

  /** @param {unknown} name */
  assert(name) {
    const tool = assertToolAllowed(this.policy, name);
    if (!this.allowedNames.has(tool.name)) {
      throw new BridgeError("policy_denied", `tool is disabled by active tool groups: ${tool.name}`, {
        details: { tool: tool.name },
      });
    }
    return tool;
  }

  /** @param {{ toolGroups?: Iterable<string> | null, includeCore?: boolean }} [options] */
  names(options = {}) {
    if (!options.toolGroups) return [...this.allowedNames];
    return toolNamesForPolicy(this.policy, options).filter((name) => this.allowedNames.has(name));
  }

  /** @param {{ toolGroups?: Iterable<string> | null, includeCore?: boolean }} [options] */
  definitions(options = {}) {
    return policyTools(this.policy, options).filter((tool) => this.allowedNames.has(tool.name)).map(publicDefinition);
  }
}
