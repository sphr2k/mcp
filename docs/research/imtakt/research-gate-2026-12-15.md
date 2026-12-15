# Research Gate #36 – historische Datenbasis & Train-Matching (2026-12-15)

Stand: 2026-12-15, Branch `research/imtakt-gate-36`, Skripte in `specs/imtakt-research/`.
Jede Aussage ist markiert: **[gemessen]** = in diesem Spike ausgeführt, **[code]** = aus Quellcode/Doku verifiziert, **[abgeleitet]** = Hochrechnung, **[ungeklärt]** = offen/blockiert.

## 1. Quellenvergleich

| Quelle | Was sie ist | Zeitraum **[gemessen/code]** | Granularität | IDs | Zugriff / Lizenz |
|---|---|---|---|---|---|
| piebro/deutsche-bahn-data (HF) | DB **Timetables API (IRIS)**: `plan`/`fchg`-XML, vom Projekt zu Parquet verarbeitet | Raw ab 2024-07; bis 2025-11-02 nur ~100 größte Stationen, danach alle Stationen **[code]** | Raw: Fetch-Blöcke, massgeblich 4× täglich **[code]**, Commits auf HF ca. 3× täglich (Nov 2026 gemessen); monatlich prozessiert | `id` = `{dailyTripId}-{YYMMDDHHMM}-{stopIndex}`; `train_line_ride_id` = dailyTripId (wird folgetags typischerweise wiederverwendet **[code: IRIS-Swagger]**), `eva`, `tl.t/n/o` | HF, CC BY 4.0 (DB). `monthly_processed_data` 2026-11 (348 MB) publiziert 2026-12-03 **[gemessen: HF-Commits]**; Raw 2026-12-14 vorhanden, 2026-12-15 am Messtag 16:10 MEZ noch nicht **[gemessen]** |
| Bahn-Vorhersage | **dieselbe IRIS/Timetables-API**, eigener Crawler (alle EVAs; `get_recent_changes` 5-min-/`get_all_changes` 10-min-Fenster, 40 Threads **[code: crawler/change.py]**) | seit 2021-09-01 (Partitionierung **[code]**) | interne DB: `plan_compressed`/`change_compressed` = vollständiges IRIS-JSON (kompakt sortiert, zstd-3) **[code: helpers/json_storage.py]**; Schlüssel intern gehasht (`xxhash64(id)`), **Original-ID bleibt im Payload** **[code: database/unique_change.py, plan_by_id.py]** | wie IRIS; geparster Datensatz: gehashte `trip_id`, Kategorie+Nummer, Linie, `stop_id` | Mobilithek: Jahresarchive (geparst Parquet / roh Brotli-CSV) **nach Jahresende**, Login erforderlich; ODbL, Attribution Bahn-Vorhersage/DB/Trainline/DELFI **[code/Doku]**. **Kleines EVA-Sample wurde nicht wiederhergestellt (Login) [ungeklärt]** |
| Traines (`public-transport-statistics`) | Sammler für Realtime-API-Verkehr (u. a. TSTP) + GTFS-RT; DB-Ingest über altes `hafas-client/p/db` **[code: ingest/extract-hafas.js]** | Rohverkehr seit 2022-10 lt. README **[code]**; im Repo **kein Vendo-Code gefunden** **[gemessen: gh code search]** | FPTF-Samples (`trip_id`, `line_fahrtnr`, `station_id`=EVA, `scheduled_time`, `sample_time`); Sample-Tabelle wird auf ~2 Tage gestutzt, nur Histogramme bleiben **[code: schema.de_db.sql]**; `response_log.ctrs` = Zähler, keine Payloads **[code]** | FPTF/HAFAS-tripId **des alten HAFAS-Endpunkts** – Äquivalenz zu aktuellen Vendo-HAFAS-IDs **[ungeklärt]** | Dashboard + SQL-Histogramme öffentlich (Gast); Rohdaten „on request“ – **Anfrage gestellt, Antwort offen [ungeklärt]**; Code MIT **[gemessen: gh]**, Datenkonditionen **[ungeklärt]** |
| DELFI GTFS-RT via mirror.traines.eu | GTFS-RT (nicht Vendo/IRIS) | Archiv seit 2023-03, ~70 GB/Monat **[code]** | TripUpdates gegen statisches GTFS | GTFS-`trip_id` + Service-Datum – Join per Konstruktion | öffentlich; Eignung für DB-Fernverkehr in #29 zu prüfen **[ungeklärt]** |

**Wichtigster Befund zur Ingestion [gemessen]:** `monthly_processed_data_change` allein ist als IRIS-Quelle **unzureichend**. `fchg`-Snapshots decken nur ein rücklaufendes Fenster ab; ICE 947 am 2024-12-16 fehlt in `_change` für Köln…Bielefeld und ist in `monthly_processed_data` (Plan+Change final zusammengeführt) vollständig vorhanden. Für die Pipeline ist daher der prozessierte Endzustand je Stopp die Basis; Raw/`_plan`+`_change` nur für Provenance/Semantikprüfung. Dateinamen der Raw-Blöcke 2026-12-13/14 deuten zudem Lücken an (13.12. 13–15h, 14.12. 04–10h nicht in Dateinamen enthalten) **[gemessen, Abdeckung durch Reach-back ungeklärt]**.

Frische-Fazit: Monatlich prozessiert = bis zu ~2–4 Wochen alt (2026-11-Stand am 2026-12-15) **[gemessen]** – für aktuelle Prognosen nur mit täglicher Raw-Verarbeitung brauchbar; Raw-Lag ~1 Tag gemessen.

## 2. DB-Vendo-Identitäten

**Live [gemessen 2026-12-15, dieser Host]:** `db-vendo-client@6.11.3`, alle Profile scheitern: `db`/`dbnav` → Akamai `OPS_BLOCKED` (app.services-bahn.de), `dbweb` → `Access Denied` (int.bahn.de), `dbris` → 401 (kein API-Key; `journeys` NotImplemented). Skript: `specs/imtakt-research/capture-vendo.mjs`, Ergebnis `results/vendo-capture.json`. Das deckt sich mit bekannten Blocking-Meldungen seit 2026-05 (Client-Issue #78). **Ob Cloudflare-Worker-Egress ebenfalls blockiert ist, ist [ungeklärt] und muss vor jeder #29-Entscheidung von einem Worker aus gemessen werden.**

**Archivierte echte Antworten [gemessen: db-vendo-client `docs/dumps` @ c228bffaa279, Capture 2024-12-16, DB-Navigator-App]:**

- Boards (`bahnhofstafel/abfahrt|ankunft`): je Position `zuglaufId` (HAFAS-tripId, undurchsichtig kodiert, enthält u. a. `#DA#` Service-Datum DDMMYY, `#1S#/#1T#` Ursprung+Sollzeit, `#LS#/#LT#` Ziel, `#ZE#` Zugnummer, `#CA#` Gattung), `kurztext` (z. B. `ICE`, `RE`), `mitteltext` („ICE 840“), `produktGattung`, EVA (`abfrageOrt.evaNr`, z. B. Berlin Hbf 8011160 **und** 8098160 tief), Sollzeit (`abgangs-/ankunftsDatum`), Echtzeit (`ez…Datum`). **Kein separates `fahrtNr`-Feld im Mob-Payload.**
- Zuglauf/Routensuche (`halte[]` je Stopp): EVA+Name, Soll-/Echtzeit je Event, plus `verkehrsmittelNummer` (Zuglauf) bzw. in der Routensuche je Abschnitt `risZuglaufId` (`ICE_842`, Vorlage ohne Datum) und `risAbfahrtId` (`{eva}_{ISO-Zeit}`) **[gemessen]**.
- FPTF-Abbildung **[code: db-vendo-client parse/]:** `tripId = zuglaufId`; `line.fahrtNr` wird synthetisiert (Kette u. a. `verkehrsmittelNummer`, sonst Ziffern aus `mitteltext`) – für Boards fragil; `line.id` ein Slug. RIS-IDs werden in FPTF nicht als Trip-ID exponiert (nur Fallback in `parseLine`).
- Profil-Tabelle **[code: README des Clients]:** `db`/`dbnav` HAFAS-tripIds, `fahrtNr` nur bei Journeys „actual“, bei Boards/`trip` „unreliable/route id“; `dbweb` `fahrtNr` nur Route-ID; `dbris` RIS-tripIds + echte `fahrtNr`, aber nur Boards und nur mit Key; Quoten/Blocking je Profil dort dokumentiert.

## 3. Matching-Benchmark IRIS ↔ Vendo

Setup **[gemessen]**: Zeitgleiche Paare desselben Verkehrstags 2024-12-16 – Vendo-Dumps (Boards Berlin Hbf, Zuglauf ICE 947 Köln→Berlin, Routensuche Berlin→Köln) gegen piebro `monthly_processed_data` Dezember 2024 (IRIS-Endzustand). 415 Vendo-Events; Ground Truth = strikter Schlüssel (Typ aus `kurztext`, Nummer, EVA, Soll-Minute, Event) ist beidseitig eindeutig **und** IRIS-Service-Startdatum (aus `id`-Datumsanteil) == Vendo-Service-Datum. Trip-Split (Hash der Ride-ID) für Dev/Holdout. Caveat: Regel A ist per Konstruktion auf der GT perfekt – aussagekräftig sind (a) die unabhängig verifizierte Zuglauf-Route, (b) die Regelvergleiche B–F, (c) die Coverage nach Kategorie/Quelle.

**Ergebnisse (Holdout, n=61 GT-Events):**

| Regel | Precision | Coverage | FP | Ambiguous |
|---|---|---|---|---|
| A: Typ+Nummer+EVA+Sollzeit+Event | 1.000 [95%-KI 0.941–1.000] | 1.000* | 0 | 0 |
| B: ohne Typ | 1.000 [0.941–1.000] | 1.000* | 0 | 0 |
| C: ohne Nummer | 0.683 [0.576–0.774] | 0.918 | 26 | 5 |
| D: nur EVA+Sollzeit+Event | 0.612 [0.492–0.720] | 0.672 | 26 | 20 |
| E: A + Sollzeit ±3 min eindeutig | 1.000 | 1.000* | 0 | 0 |
| F: A ohne EVA | 1.000 [0.941–1.000] | 1.000* | 0 | 0 |

\* tautologisch = GT-Definition; siehe Caveat oben. Skript: `specs/imtakt-research/benchmark.py`, Rohdaten `results/benchmark.json`.

**Unabhängige Verifikation [gemessen]:** Zuglauf ICE 947: 22/24 Vendo-Events matchen dieselbe IRIS-Ride-ID in monotoner Stoppfolge (die 2 fehlenden = Düsseldorf Flughafen, in piebro 12/2024 nicht enthalten). Manuelle Stichprobe (8 Paare) in `benchmark.json` (`gt_sample`).

**Coverage nach Kategorie/Quelle [gemessen]:** GT vorhanden für ICE 97/179, IC 11/23, RE 16/16; **0 für Bus (66), S (62), STR (50), U (13), RB (6)**. Boards Berlin: ICE/RE praktisch vollständig; Routensuche: 74/172 (kleine Stationen außerhalb der 12/2024-IRIS-Abdeckung + Alternativfahrten mit Service-Datum 17.12.). Nummer ist der tragende Schlüssel: Ohne Nummer bricht Precision auf 0.68 ein (parallele Abfahrten gleicher Gattung zur selben Minute am selben Bahnhof). Typ-Taxonomie muss normalisiert werden (`kurztext` statt `produktGattung`: Vendo RB/IC_EC ↔ IRIS RE/IC **[gemessen]**). Bei S-Bahn liefert Vendo als „Nummer“ die **Liniennummer** (S7), IRIS die Betriebszugnummer (7609) **[gemessen]** – Nummerngleichheit dort strukturell falsch; S braucht eine eigene, linienbasierte Regel oder bleibt `unknown`.

**Edge Cases im IRIS-Tages-Sample (Vendo-EVAs) [gemessen]:** 3× gleiche Gattung+Nummer+Service-Datum mit >1 Ride-ID; 1542 mitternachtsüberschreitende Events (Event-Datum ≠ Service-Datum); 1823 Ausfälle; 360 Ersatz-Events (`is_replacement_train`, eigene Zugnummer + `replaced_train_number`-Link). Für Ersatzverkehr ist die Orig.-Nummer der Schlüssel (`replaced_train_number`); Vendo-seitig ist die laufende Ersatznummer zu erwarten **[abgeleitet, im Sample nicht separat als GT markiert]**.

**Empfehlung:** Akzeptanz nur bei eindeutigem Kandidaten auf `(Service-Startdatum, normalisierter Typ, Zugnummer, EVA, Soll-Minute, Event)`; sonst `unknown`. ≥99 %-Precision ist mit n=61 (KI-Untergrenze 0.941) **nicht** nachgewiesen – vor #32 ist ein größerer, mehrtägiger eigener Capture (1–2 Wochen, mehrere Bahnhöfe) nötig. E (Zeitfenster) und F (ohne EVA) bringen in diesem Sample nichts und würden bei F das Stationsmapping-Risiko erzeugen – nicht verwenden. S-Bahn/Bus/Tram/U: zunächst `unknown`.

## 4. Statistik-Semantik

**[gemessen, piebro Raw 2024-12-16/17, EVAs 8098160+8000207, nur fchg]:** Snapshots je Stopp-Event: 1×2817, 2×2774, 3×889, 4×680, 5×257, 6×38, 7×9. Naives Zählen aller Snapshots bläht n um ~2,05× (Ankünfte 7625 vs. 3720 final) und die Ausfallrate von 5,51 % (final) auf 5,94 % (naiv). Nur 268/7625 Snapshots tragen eine Änderungszeit `ct` – fehlendes `ct` bedeutet „keine angekündigte Änderung“, in piebro prozessiert als Verspätung 0 gewertet **[abgeleitet aus Feldvergleich; Konvention in #30 explizit festzurren]**. Statuscodes: `c` 911, `p` 12; 0 Reinstatements (`c→p`) in diesem 2-EVA-Sample beobachtet **[gemessen, Rate ungeklärt]**. Endzustand = letzter Snapshot je (`id`, Event); Plan (`pt/pp/ps`) separat zu `fchg` (`ct/cp/cs`, `cancellation_time`) halten.

**Kennzahlen (piebro prozessiert, Dez 2024, ~100 Stationen) [gemessen]:** Ankunfts-Pünktlichkeit ≤5 min, nur gefahrene Züge: ICE 60,5 % (p50 3 / p80 15 / p90 28 min; inkl. Ausfälle im Nenner 57,1 %), IC 61,8 %, EC 57,0 %, RE 76,1 %, RB 83,1 %, S 89,6 %. Abfahrt systematisch pünktlicher als Ankunft (ICE 63,5 %) – getrennt ausweisen. Ausfälle separat mit explizitem Nenner (alle geplanten Stopp-Events) führen; „pünktlich“ immer mit Nenner-Variante labeln.

**Anschluss-Wahrscheinlichkeit:** Aus Zubringer-Ankunftsstatistiken allein **nicht** ableitbar **[abgeleitet]**. Benötigt: historische Abfahrt des Anschlusszugs (gleiche Matching-Basis), stationsspezifische Mindestumsteigezeit, idealerweise beobachtete Ist-Anschlüsse. Deadline-/Arrive-by-Wahrscheinlichkeiten sind aus denselben Endzustands-Daten kalibrierbar (Ankunftsverteilung am Ziel), aber als eigenes Feature mit eigenem Nenner zu führen.

## 5. Storage-Spike

**[gemessen, lokal]:** Dez 2024 prozessiert: 2.020.288 Stopp-Zeilen → 3.188.732 Stopp-Events → Aggregat (Typ×EVA×Wochentag×Event, Buckets + P50/80/90) 13.092 Zeilen → SQLite 991.232 B (~76 B/Zeile), DuckDB→SQLite-Schreiben 0,06 s, Point-Query (Index) ~0,006 ms (210 Wiederholungen, lokal). **Obere Schranke alle Stationen:** 5400 EVA × ~8 Typen × 7 × 2 ≈ 605k Aggregat-Zeilen/Monat ≈ 46 MB/Monat bei gleicher Dichte **[abgeleitet]**; 12 Monate ≈ 550 MB – innerhalb D1 Paid (10 GB), über Free (500 MB) **[code: Cloudflare-D1-Limits per Exa verifiziert]**. Echte Kombinationen liegen deutlich unter der Schranke. Remote-D1-Import/-Latenz **[ungeklärt]** (keine Deploy-Autorisierung; lokaler SQLite-Proxy). Dateigröße Nov 2026 (348 MB, alle Stationen) vs. Dez 2024 (60,6 MB): Faktor 5,74 **[gemessen]** – DuckDB-Verarbeitung eines Monats bleibt Sekundenbereich **[abgeleitet aus Spike-Laufzeit]**.

## 6. Entscheidungen & Konsequenzen

- **Bevorzugte historische Quelle (#30):** piebro `monthly_processed_data` (Endzustand) als Statistikbasis, täglich inkrementell aus Raw-Blöcken ergänzt (Watermarks: `source_revision` = HF-Commit, `data_through` = max Event-Zeit, `computed_at`, `last_successful_sync`, Fehlerzähler je EVA/Block). Bahn-Vorhersage als längere Historie (ab 2021) für Backfill prüfen, sobald ein Mobilithek-Sample verfügbar ist **[ungeklärt]** – IDs dort sind im Payload erhalten, geparste `trip_id` gehasht.
- **Matching (#32):** Nur Regel A (s. o.), fail-closed `unknown`; S-Bahn/Bus/Tram/U zunächst ohne Historie. Vor Produktiv-`plan/show`-Prognosen: mehrtägiger Live-Capture (eigene Vendo-Antworten) als Holdout-Goldstandard, Ziel: Precision-KI-Untergrenze ≥0,99 bei Fernverkehr.
- **Live-Adapter (#29):** Größtes Risiko ist nicht das Datenmodell, sondern **Egress-Blocking**: von dieser Maschine sind alle Vendo-Profile blockiert **[gemessen]**. Vor Architektur-Festlegung: Test von einem Cloudflare Worker aus fahren; falls blockiert, MOTIS/Transitous (DELFI GTFS-RT, eigener Mirror seit 2023 vorhanden) ernsthaft als Live-Quelle evaluieren – dort ist der Historien-Join über GTFS-`trip_id`+Datum direkt lösbar **[abgeleitet]**, Abdeckung/Qualität für Fernverkehr **[ungeklärt]**.
- **Storage (#30):** Stateless Worker + D1 ohne DO ist durch Größenordnung gedeckt **[abgeleitet]**; R2 nur als optionaler Raw-Spiegel. Remote-Importmessung bleibt offener Punkt.
- **Blocker:** (1) Traines-Rohdaten-Antwort offen – ihre FPTF_alt-Historie könnte die Vendo-ID-Brücke direkt liefern, Äquivalenz ungeklärt. (2) Bahn-Vorhersage-Mobilithek-Sample (Login) nicht wiederhergestellt. (3) Live-Vendo-Capture von hier blockiert; archived Dumps sind ein Stichtag (2024-12-16). (4) Remote-D1 nicht gemessen.

## Reproduzierbarkeit

- `uv run specs/imtakt-research/benchmark.py` → `results/benchmark.json`
- `uv run specs/imtakt-research/storage_spike.py` → `results/storage_spike.json`
- `cd specs/imtakt-research && bun install && bun run capture:vendo` → `results/vendo-capture.json`
- Quellen: piebro HF `resolve/main` (Datei-SHA256-16 im JSON), db-vendo-client Dumps @ `c228bffaa279`, Bahnvorhersage GitLab `master` @ Clone vom 2026-12-15, Traines Schema `schema.de_db.sql` @ `28b63e9ec880`.
