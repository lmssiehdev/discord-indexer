# Search benchmark

Runs 30 labelled questions against each search engine on real Discord history and reports how often a relevant message (the original question or a direct reply to it) ranks in the top 1, 5 and 10.

## Data

The [MeshCore Discord archive](https://github.com/MrAlders0n/meshcore-discord-archive) (MIT), five help-heavy channels, 78,948 messages. `meshcore-queries.json` holds only message ids and the questions. The questions were written by a separate agent that never saw the engines: each one rephrases a real question from the archive, once as a full sentence (`natural`) and once as a keyword search (`keywords`).

## Run

```sh
mkdir -p /tmp/meshcore && cd /tmp/meshcore
for c in troubleshooting hardware meshcore-app node-builds-antennas development; do
  curl -fLo "$c.html" "https://raw.githubusercontent.com/MrAlders0n/meshcore-discord-archive/main/MeshCore/General%20Chat/$c.html"
done
cd -
bun apps/server/bench/import-html.ts /tmp/meshcore/bench.db /tmp/meshcore/*.html
meilisearch --master-key bench-master-key-0123456789 &   # any Meilisearch 1.x
MEILISEARCH_URL=http://127.0.0.1:7700 MEILISEARCH_KEY=bench-master-key-0123456789 \
  bun apps/server/bench/run.ts /tmp/meshcore/bench.db apps/server/bench/meshcore-queries.json /tmp/meshcore/results.json
```

## Results (2026-11-30, Meilisearch 1.52)

| Engine                                              | Style    | hit@1   | hit@5   | hit@10  | MRR      | p50   |
| --------------------------------------------------- | -------- | ------- | ------- | ------- | -------- | ----- |
| SQLite, all words (before)                          | natural  | 0%      | 0%      | 0%      | 0.00     | 0.8ms |
| SQLite, all words (before)                          | keywords | 13%     | 23%     | 23%     | 0.17     | 0.2ms |
| **SQLite, all words first, then any word, stemmed** | natural  | **27%** | **57%** | **73%** | **0.41** | 25ms  |
| **SQLite, all words first, then any word, stemmed** | keywords | 23%     | 47%     | 50%     | 0.33     | 8.5ms |
| Meilisearch, default                                | natural  | 10%     | 10%     | 10%     | 0.10     | 1.4ms |
| Meilisearch, default                                | keywords | **27%** | **50%** | **60%** | **0.37** | 1.4ms |
| Meilisearch, `frequency`                            | natural  | 17%     | 20%     | 27%     | 0.18     | 1.7ms |
| Meilisearch, `frequency`                            | keywords | 27%     | 50%     | 60%     | 0.35     | 1.4ms |

Both engines drop the same English stopwords. With 30 questions, a difference of one question is about 3 points, so the keyword results are close to a tie; the full-sentence gap is not.
