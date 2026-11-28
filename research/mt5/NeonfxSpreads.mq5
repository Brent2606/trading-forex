//+------------------------------------------------------------------+
//| NeonfxSpreads.mq5                                                |
//| Measures the spread per hour of the day once more for the        |
//| markets named below, for which NeonfxExportMarkets could not get |
//| the ticks in time. Writes MQL5/Files/neonfx_markets/             |
//| spreads_extra.csv in the same form as spreads.csv.               |
//| It only reads data: it never opens, changes or closes a trade.   |
//+------------------------------------------------------------------+
#property copyright   "NEONFX"
#property version     "1.00"
#property description "Measures the spread per hour again for the named markets and writes MQL5/Files/neonfx_markets/spreads_extra.csv. Reads data only; never trades."
#property script_show_inputs

input string InpMarkets     = "DE40";  // Markets to measure again (comma separated, the broker's names)
input int    InpSpreadDays  = 21;      // Days of ticks used to measure the real spread
input int    InpWaitSeconds = 600;     // Longest wait for the ticks of one market (seconds)

#define FOLDER "neonfx_markets\\"

//--- Waits until the terminal has ticks of the whole period for this market, or the time is up.
bool WaitForTicks(const string sym, const long fromMsc, const long toMsc)
  {
   uint t0 = GetTickCount();
   while(!IsStopped() && GetTickCount() - t0 < (uint)InpWaitSeconds * 1000)
     {
      MqlTick first[];
      ResetLastError();
      // The oldest day first: when that one is in, the newer ones are too.
      int n = CopyTicksRange(sym, first, COPY_TICKS_INFO, (ulong)fromMsc, (ulong)(fromMsc + (long)4 * 86400 * 1000));
      ArrayFree(first);
      if(n > 0)
         return true;
      Comment(StringFormat("NEONFX spreads: waiting for the ticks of %s (%d s)...", sym, (GetTickCount() - t0) / 1000));
      Sleep(3000);
     }
   return false;
  }

//--- The same measurement as in NeonfxExportMarkets: per tick, per second, and in the first minute of the hour.
long MeasureSpreads(const string name, const string sym, const int fh)
  {
   double point = SymbolInfoDouble(sym, SYMBOL_POINT);
   double sumTick[24], sumTime[24], durTime[24], sumOpen[24], durOpen[24];
   long cnt[24];
   ArrayInitialize(sumTick, 0.0);
   ArrayInitialize(sumTime, 0.0);
   ArrayInitialize(durTime, 0.0);
   ArrayInitialize(sumOpen, 0.0);
   ArrayInitialize(durOpen, 0.0);
   ArrayInitialize(cnt, 0);
   long endMsc = (long)TimeTradeServer() * 1000;
   long total = 0;
   WaitForTicks(sym, endMsc - (long)InpSpreadDays * 86400 * 1000, endMsc);
   for(int d = InpSpreadDays; d >= 1 && !IsStopped(); d--)
     {
      long fromMsc = endMsc - (long)d * 86400 * 1000;
      long toMsc = fromMsc + 86400 * 1000;
      MqlTick ticks[];
      int n = -1;
      for(int attempt = 0; attempt < 10 && n < 0 && !IsStopped(); attempt++)
        {
         ResetLastError();
         n = CopyTicksRange(sym, ticks, COPY_TICKS_INFO, (ulong)fromMsc, (ulong)toMsc);
         if(n < 0)
            Sleep(3000);
        }
      if(n <= 0)
         continue;
      total += n;
      for(int i = 0; i < n; i++)
        {
         if(ticks[i].bid <= 0 || ticks[i].ask <= 0 || ticks[i].ask < ticks[i].bid)
            continue;
         double sp = (ticks[i].ask - ticks[i].bid) / point;
         long t = ticks[i].time_msc;
         int hr = (int)((t / 3600000) % 24);
         long inHour = t % 3600000;
         long stand = (i + 1 < n) ? ticks[i + 1].time_msc - t : 0;
         if(stand > 60000)
            stand = 60000;
         if(stand > 3600000 - inHour)
            stand = 3600000 - inHour;
         if(stand < 0)
            stand = 0;
         sumTick[hr] += sp;
         cnt[hr]++;
         sumTime[hr] += sp * stand;
         durTime[hr] += (double)stand;
         if(inHour < 60000)
           {
            long part = stand < 60000 - inHour ? stand : 60000 - inHour;
            sumOpen[hr] += sp * part;
            durOpen[hr] += (double)part;
           }
        }
      ArrayFree(ticks);
     }
   if(total == 0)
     {
      PrintFormat("%s: no ticks for the spread measurement (error %d)", name, GetLastError());
      return 0;
     }
   for(int hr = 0; hr < 24; hr++)
      if(cnt[hr] > 0)
         FileWriteString(fh, name + "," + IntegerToString(hr) + "," + IntegerToString(cnt[hr]) + "," +
                         DoubleToString(sumTick[hr] / cnt[hr], 2) + "," +
                         (durTime[hr] > 0 ? DoubleToString(sumTime[hr] / durTime[hr], 2) : "") + "," +
                         DoubleToString(durTime[hr] / 1000.0, 0) + "," +
                         (durOpen[hr] > 0 ? DoubleToString(sumOpen[hr] / durOpen[hr], 2) : "") + "," +
                         DoubleToString(durOpen[hr] / 1000.0, 0) + "\n");
   return total;
  }

void OnStart()
  {
   FolderCreate("neonfx_markets");
   FileDelete(FOLDER + "spreads_done.txt");
   int spr = FileOpen(FOLDER + "spreads_extra.csv", FILE_WRITE | FILE_TXT | FILE_ANSI);
   if(spr == INVALID_HANDLE)
     {
      PrintFormat("Cannot write to MQL5/Files/neonfx_markets (error %d)", GetLastError());
      return;
     }
   FileWriteString(spr, "pair,server_hour,ticks,mean_spread_points,time_spread_points,seconds,open_spread_points,open_seconds\n");
   string names[];
   int k = StringSplit(InpMarkets, ',', names);
   int done = 0;
   for(int i = 0; i < k && !IsStopped(); i++)
     {
      string sym = names[i];
      StringTrimLeft(sym);
      StringTrimRight(sym);
      if(sym == "" || !SymbolSelect(sym, true))
        {
         PrintFormat("%s: not offered by this broker", sym);
         continue;
        }
      Comment(StringFormat("NEONFX spreads: %s (%d of %d)...", sym, i + 1, k));
      long ticks = MeasureSpreads(sym, sym, spr);
      FileFlush(spr);
      PrintFormat("%s: %d ticks measured", sym, ticks);
      if(ticks > 0)
         done++;
     }
   FileClose(spr);
   if(!IsStopped())
     {
      int fin = FileOpen(FOLDER + "spreads_done.txt", FILE_WRITE | FILE_TXT | FILE_ANSI);
      if(fin != INVALID_HANDLE)
        {
         FileWriteString(fin, IntegerToString(done) + " of " + IntegerToString(k) + " markets measured\n");
         FileClose(fin);
        }
     }
   Comment(StringFormat("NEONFX spreads finished: %d of %d markets measured", done, k));
   PrintFormat("NEONFX spreads finished: %d of %d markets", done, k);
  }
//+------------------------------------------------------------------+
