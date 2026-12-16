// Entrypoint for the pumpfun-replay/v2 harness.
//
// The hello message carries caps/fees/capital; each batch carries one slot of
// events, marks and fills; the strategy answers with orders for that slot.
// All decision logic lives in strategy.ts (SecondWave); this file only wires
// the vendored SDK shim to it. Deterministic: no clock, no randomness, no
// network, no environment reads.

import { runBot } from './vendor/makefun-bot.ts';
import { SecondWave } from './strategy.ts';

const bot = new SecondWave();

await runBot({
  onHello(_state) {
    // Nothing to precompute: tracks are built from the batch stream itself.
  },
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
  onDone(_state, _done) {
    // The harness flattens open positions itself; no reply is sent.
  },
});
