// Project only the public snapshot. Never spread a host selection, journal or
// authority record onto the listener channel.
export function authorityBinding(state) {
  return Object.freeze({
    protocolVersion: state.protocolVersion,
    projectId: state.projectId,
    sessionId: state.sessionId,
    reviewRoundId: state.reviewRoundId,
    phase: state.phase,
    reviewVersion: state.reviewVersion,
    captureVersion: state.captureVersion,
    approvedVersion: state.approvedVersion,
    approvedCaptureVersion: state.approvedCaptureVersion,
    revision: state.revision,
  });
}
