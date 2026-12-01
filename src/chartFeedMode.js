// Read-only curve and PumpSwap sockets follow a real mint in simulation and live.
// Wallet account subscriptions stay live-only. A desk-created sim mint has no curve.

function readOnlyFeedsForMint({ mint, localSim } = {}) {
  return Boolean(mint) && localSim !== true;
}

function accountFeedEnabled(simulationMode) {
  return simulationMode !== true;
}

module.exports = {
  readOnlyFeedsForMint,
  accountFeedEnabled
};
