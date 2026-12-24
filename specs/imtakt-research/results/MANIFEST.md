# Raw capture data outside git

The raw Transitous live captures (`live-capture[-holdout]-<day>.json`, ~100 MB
uncompressed) are attached to the GitHub pre-release
[`research-imtakt-36-data`](https://github.com/sphr2k/mcp/releases/tag/research-imtakt-36-data)
as `.json.gz`. `live_benchmark.py` reads the uncompressed files from this directory.

```bash
cd specs/imtakt-research/results
gh release download research-imtakt-36-data --repo sphr2k/mcp --pattern 'live-capture*.json.gz'
shasum -a 256 -c <(sed -n 's/^| `\(.*\)` | `\(.*\)` |$/\2  \1/p' MANIFEST.md)
gunzip live-capture*.json.gz
```

| File                                      | SHA256                                                             |
| ----------------------------------------- | ------------------------------------------------------------------ |
| `live-capture-2026-12-11.json.gz`         | `28186f05e77aa614a352b8d6d43e5f4a58656c966e4487d8989ab2780947d792` |
| `live-capture-2026-12-12.json.gz`         | `cba1e319c09edd1f6385697643fac8fcc2d89ce8abb1d734bf4c6d9060ba7a11` |
| `live-capture-2026-12-13.json.gz`         | `89d6e967334eb778d1c84d37e7f381297e40d50d05f1852f08c9c9d7a3cf9305` |
| `live-capture-2026-12-14.json.gz`         | `05e786de8154aea1144dc2b654ec50357e7935bee289580de661fe2bf0d19055` |
| `live-capture-holdout-2026-12-11.json.gz` | `00744738209d93acc12081dafeb66896aad071853673e0cdfc0d1eb33dc356d4` |
| `live-capture-holdout-2026-12-12.json.gz` | `8a36f223974323da71f989b6f2232d7a820f9fcd1154be2082a465f8ca54f34a` |
| `live-capture-holdout-2026-12-13.json.gz` | `50e752f75ef2ad680399412d5d3897f464e9034cbd04e497104db6121c235422` |
| `live-capture-holdout-2026-12-14.json.gz` | `ed22c84481405a7c5d11ef384b1b8d3d28c08ed7f92a624617847849f71b4293` |
