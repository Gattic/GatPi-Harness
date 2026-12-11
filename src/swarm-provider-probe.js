"use strict";

/**
 * Reachability of the model providers a swarm run's members launch on.
 *
 * `/swarm` probes every member's provider before it creates a run, so a dead
 * endpoint is refused up front instead of failing the run's first attempt. A
 * run blocked on an unreachable provider probes it the same way before it
 * resumes. A probe asks only whether the endpoint answers HTTP: any response
 * below 500, an authentication refusal included, proves it is up.
 */

const { roleModelEnvName } = require("./role-contracts");
const { roleLaunchModel } = require("./subagents");
const { memberLaunchContract } = require("./swarm-subagent-executor");

const PROBE_TIMEOUT_MS = 5_000;

function modelKey(entry) {
  return entry?.provider && entry?.id ? `${entry.provider}/${entry.id}` : null;
}

/** The configured endpoint of `model` ("provider/id") in a launch context, or null. */
function modelEndpoint(launchContext, model) {
  const entry = (launchContext?.availableModels || []).find((candidate) => modelKey(candidate) === model);
  return entry?.baseUrl ? String(entry.baseUrl).replace(/\/+$/, "") : null;
}

/** GET <baseUrl>/models within the probe timeout. Never throws. */
async function probeEndpoint(baseUrl, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  try {
    const response = await fetch(`${baseUrl}/models`, { method: "GET", signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel();
    return response.status < 500
      ? { reachable: true, detail: `HTTP ${response.status}` }
      : { reachable: false, detail: `HTTP ${response.status}` };
  } catch (error) {
    const cause = error?.cause?.code || error?.cause?.message || error?.name || error?.message;
    return { reachable: false, detail: String(cause || "request failed") };
  }
}

/** The model and endpoint each member of a run input launches on. */
function memberEndpoints(members, { roleRegistry, launchContext }) {
  return (members || []).map((member) => {
    const contract = memberLaunchContract(roleRegistry, member.roleId);
    const model = roleLaunchModel(contract, launchContext).resolvedModel.model;
    return { handle: member.handle, roleId: contract.roleId, model, baseUrl: modelEndpoint(launchContext, model), envName: roleModelEnvName(contract.roleId) };
  });
}

/**
 * Probe every distinct endpoint the members launch on. Resolves with the
 * unreachable members, each with its probe detail; an empty list means the run
 * may start. A model without a configured endpoint cannot be probed and is
 * left to fail on its first request.
 */
async function unreachableMembers(members, context) {
  const endpoints = memberEndpoints(members, context).filter((entry) => entry.baseUrl);
  const probes = new Map();
  for (const entry of endpoints) if (!probes.has(entry.baseUrl)) probes.set(entry.baseUrl, probeEndpoint(entry.baseUrl));
  const results = new Map(await Promise.all([...probes].map(async ([baseUrl, probe]) => [baseUrl, await probe])));
  return endpoints.filter((entry) => !results.get(entry.baseUrl).reachable).map((entry) => ({ ...entry, detail: results.get(entry.baseUrl).detail }));
}

module.exports = { PROBE_TIMEOUT_MS, modelEndpoint, probeEndpoint, memberEndpoints, unreachableMembers };
