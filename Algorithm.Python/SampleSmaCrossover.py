# Copyright 2014-2026 QuantConnect Corporation.
# Licensed under the Apache License, Version 2.0.
from AlgorithmImports import *

class SampleSmaCrossover(QCAlgorithm):
    """Small, long/flat SPY daily SMA example for local LEAN backtesting."""

    def initialize(self):
        self.set_start_date(2013, 10, 7)
        self.set_end_date(2013, 11, 15)
        self.set_cash(100000)
        self.set_brokerage_model(BrokerageName.DEFAULT, AccountType.CASH)

        self._symbol = self.add_equity("SPY", Resolution.DAILY).symbol
        self._fast = self.sma(self._symbol, 5, Resolution.DAILY)
        self._slow = self.sma(self._symbol, 10, Resolution.DAILY)
        self.set_warm_up(10, Resolution.DAILY)
        self._was_above = None

        self.debug("SAMPLE_BACKTEST_INITIALIZED: SPY daily 5/10 SMA; cash account; long/flat only.")

    def on_data(self, data):
        if self.is_warming_up or not self._fast.is_ready or not self._slow.is_ready:
            return

        above = self._fast.current.value > self._slow.current.value
        if above and self._was_above is not True:
            self.set_holdings(self._symbol, 0.5)
            self.debug(f"SAMPLE_SIGNAL: bullish crossover at {self.time:%Y-%m-%d}")
        elif not above and self._was_above is True:
            self.liquidate(self._symbol)
            self.debug(f"SAMPLE_SIGNAL: bearish crossover at {self.time:%Y-%m-%d}")

        self._was_above = above

    def on_end_of_algorithm(self):
        self.debug("SAMPLE_BACKTEST_FINISHED")
