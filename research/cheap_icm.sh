#!/bin/sh
# Step 4 of the markets test (README, "only the cheap markets, in their own hours"): five markets,
# entries in their home session only, one model trained on 2020-2026 and judged backwards on
# 2016-2019. Plan and bar were committed before this ran.
cd /opt/neonfx-research
export SPREADS=/work/mkt/spreads.json CPU_SHARES=512 MARKETS=1 BOOKS=/work/mkt/books_cheap
export ONLY=XAUUSD,USTEC,US30,DE40,JP225 HOME_ONLY=1 TEST_FROM=2016-01-01 TEST_TO=2020-01-01
v() { name=$1; shift; env "$@" LABEL="$name" ./run.sh "$name" ml_lab.py "mkt/hourly mkt/daily"; }
rm -rf mkt/books_cheap
SET="TF=H1 HTF=0 CLOCK=1 SKIP_HOURS=23,0,1 SL_ATR=1.5 TP_ATR=1.5 SPLIT_YEAR=2017"
for seed in 7 11 23; do
  v cheap_m1_s$seed HORIZON=24 FLAT_HOUR=23 SEED=$seed $SET
  v cheap_m2_s$seed EXIT=time HORIZON=4 SEED=$seed $SET
done
v cheap_m1_stress HORIZON=24 FLAT_HOUR=23 SEED=7 SPREAD_MULT=2 $SET
v cheap_m2_stress EXIT=time HORIZON=4 SEED=7 SPREAD_MULT=2 $SET
docker run --rm --network none --cpus 1 --cpu-shares 512 -e BAR_T=2.5 -e BUCKETS=10,5 -v /opt/neonfx-research:/work -w /work neonfx-research python -W ignore markets_verdict.py mkt/books_cheap 2017 > cheap_verdict.log 2>&1
echo ALLDONE > cheap_icm.done
