// pump-sharpe: a launch sniper retuned for hourly Sharpe ratio (agent-fun/replay/v2).
// The strategy lives in strategy.ts; this file only wires it to the harness.
// The grader runs `node /bot/main.ts`.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
