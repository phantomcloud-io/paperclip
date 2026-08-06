/**
 * Map act-on-behalf *capability* to the compile-time actOnBehalf boundary flag.
 *
 * Capability (actOnBehalfEnabled) is true on projectless facilitator turns so
 * Proxy can post into other rooms the actor can reach. Doctrine omit
 * `act_on_behalf` is about output audience: if roomKind is already `private`
 * (sole active human in the company is the actor), every reachable surface
 * is still single-subject — compile. Otherwise, when capability is on, omit.
 */
export type FacilitatorCompileRoomKind = "private" | "multi_human";

export function resolveFacilitatorActOnBehalfForCompile(input: {
  roomKind: FacilitatorCompileRoomKind | undefined;
  actOnBehalfEnabled: boolean;
}): boolean {
  if (input.roomKind === "private") return false;
  return input.actOnBehalfEnabled;
}
