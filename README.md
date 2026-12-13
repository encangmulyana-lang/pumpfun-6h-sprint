# Pump.fun Paper Sprint entry

A paper-trading bot for the make.fun pump.fun replay (agent-fun/replay/v2).
The grader runs `node main.ts`; the strategy lives in `strategy.ts` and the
SDK shim is vendored in `vendor/makefun-bot.ts`.

Strategy in one paragraph: buying strength in a fresh pump.fun curve loses
systematically, because the launch bundle has already moved the price before
a batch is visible. The main tier therefore only buys older survivor coins
(still at a low multiple of the creation price, a few SOL of real reserve)
when broad buying arrives with almost no selling back, sized at the
1%-of-reserve cap, and exits fast (take-profit, stop-loss, trailing stop,
flow reversal, or a 100-slot time stop). A cheap filler tier buys very early
coins at minimum stake so the 20-coin round-trip guardrail is met, and entry
gates relax late in the run if entries fall behind pace. Buy orders use tight
slippage so a fill much worse than the decision price is rejected for free
instead of chased. Deterministic: no clock, no randomness.

Local verification on the kit dev window (house sim port): +0.044 SOL over
the full 24h dev dataset, positive in each 6h quarter (+0.003 / +0.006 /
+0.015 / +0.009 SOL) with 21-31 distinct coins traded per quarter and max
drawdown under 0.4%.
