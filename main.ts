// Pump.fun Paper Sprint entry: confirmed early momentum with fast rotation.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and
// the SDK shim is vendored beside it in vendor/makefun-bot.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
