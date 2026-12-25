[English](README.md) | [Deutsch](README.de.md)

# StudioMeyer RAG Docs Sync

Synchronisiere Markdown- und Textdokumentation aus einem GitHub-Repository mit deinem [StudioMeyer RAG](https://studiomeyer.io/de/services/rag)-Archiv. Die Action erstellt Dokumente anhand ihrer relativen Repository-Pfade, aktualisiert geänderte Dokumente und überspringt unveränderte Inhalte. Sie verwendet den öffentlichen Endpunkt des Model Context Protocol (MCP).

## Schnellstart

1. Erstelle in deinem StudioMeyer RAG-Archiv einen Dienstschlüssel (`rags_...`) mit Schreibrecht. Der Schlüssel ist an dieses Archiv gebunden.
2. Öffne in deinem GitHub-Repository **Settings → Secrets and variables → Actions** und hinterlege den Schlüssel als Repository-Secret `STUDIOMEYER_RAG_API_KEY`.
3. Erstelle die Datei `.github/workflows/rag-docs.yml` mit folgendem Inhalt. Passe `main` und die Pfadmuster an dein Repository an.

```yaml
name: Sync docs to StudioMeyer RAG
on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: studiomeyer-rag-docs-${{ github.ref }}
  cancel-in-progress: false

jobs:
  sync-docs:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6
        with:
          persist-credentials: false
      - uses: studiomeyer-io/studiomeyer-rag-sync-action@v1
        with:
          api-key: ${{ secrets.STUDIOMEYER_RAG_API_KEY }}
          paths: |
            docs/**/*.md
            README.md
```

Starte den Workflow manuell, um die vorhandene Dokumentation zu synchronisieren. Setze `dry-run: 'true'` im Sync-Schritt, um geplante Änderungen vorab zu sehen. Verwende pro Repository ein eigenes Archiv, damit gleichnamige relative Pfade verschiedener Repositories nicht kollidieren.

## Eingaben

| Eingabe | Pflicht | Standard | Beschreibung |
| --- | --- | --- | --- |
| `api-key` | Ja | | Archiv-Dienstschlüssel mit Schreibrecht (`rags_...`). Als GitHub-Secret hinterlegen. |
| `paths` | Nein | `docs/**/*.md`, `README.md` | Relative Glob-Muster, getrennt durch Zeilenumbrüche oder Kommas. Pfadtrenner ist `/`. |
| `base-url` | Nein | `https://rag.studiomeyer.io` | Origin des MCP-Dienstes. HTTPS verwenden. HTTP ist für lokale Loopback-Tests möglich. |
| `dry-run` | Nein | `false` | Archiv lesen und geplante Änderungen anzeigen, ohne zu schreiben. Der Archivschlüssel ist erforderlich. |

## Ausgaben

| Ausgabe | Beschreibung |
| --- | --- |
| `synced-count` | Anzahl der von RAG angenommenen neuen Dokumente oder Revisionen. Im Dry-Run immer `0`. |
| `skipped-count` | Anzahl unveränderter Dateien, nicht unterstützter Dateitypen und im Dry-Run geplanter Änderungen. |
| `failed-count` | Anzahl der Dateien oder Pfade mit Validierungs- oder Synchronisierungsfehlern. Ein Wert größer als null lässt die Action fehlschlagen. Auch eine ungültige Action-Konfiguration führt zum Fehlschlag. |

## So funktioniert die Synchronisierung

- Unterstützt werden nicht leere, gültige UTF-8-Dateien mit `.md`, `.markdown` oder `.txt` (bis 1 MiB pro Datei). Andere von den Globs erfasste Dateitypen werden übersprungen und gezählt. Der `.git`-Eintrag im Stammverzeichnis ist ausgeschlossen.
- Dokumenttitel in RAG sind relative Repository-Pfade wie `docs/guide.md`. Ein Titel darf höchstens 200 Zeichen lang sein und keine führenden oder abschließenden Leerzeichen enthalten. Pfade außerhalb des Arbeitsverzeichnisses, auch über Symlinks, werden abgelehnt.
- Alle Seiten von `list_documents` werden gelesen. Neue Titel werden über `save_report` gespeichert. Bei genau einem aktiven Dokument mit passendem Titel liest die Action alle Seiten von `fetch` und vergleicht den gespeicherten mit dem lokalen Text. Geänderte Inhalte werden per `revise_report` übertragen. Die erwartete Revision und Zustandsversion schützen vor gleichzeitig erfolgten Änderungen.
- Mehrere Dokumente mit demselben Titel oder ein einzelnes inaktives Dokument mit passendem Titel führen zu einem Fehler für diese Datei. Löse den Konflikt im Archiv und starte den Workflow erneut. Revisionskonflikte lassen die Datei fehlschlagen und können in einem neuen Lauf erneut versucht werden.
- Entfernte oder umbenannte Dateien bleiben unter ihren bisherigen Titeln im Archiv. Die Action löscht oder archiviert keine Dokumente.
- Netzwerkfehler, HTTP 429 und Serverfehler werden mit begrenzten Wiederholungen und Wartezeiten erneut versucht. `Retry-After` wird bis zur Wartezeitgrenze von 60 Sekunden berücksichtigt. Deterministische Idempotenzschlüssel sichern die Wiederholung derselben Schreiboperation ab. Ein erfolgreicher Schreibvorgang bedeutet, dass RAG die Operation angenommen hat. Die Indexierung kann asynchron abgeschlossen werden.

Im Dry-Run werden dieselben lokalen Validierungen, Archivabfragen und Inhaltsvergleiche durchgeführt. Die Action protokolliert, welche Dateien neu gespeichert oder aktualisiert würden, und zählt diese als übersprungen.

## Datenschutz und Sicherheit

StudioMeyer RAG wird bei Hetzner in Nürnberg, Deutschland (EU), betrieben. Die Action sendet die ausgewählten Dokumentationsdateien an das Archiv, an das dein Dienstschlüssel gebunden ist. Wähle die Pfade sorgfältig und halte Zugangsdaten und sensible Dateien aus der ausgewählten Dokumentation heraus. Der Schlüssel wird in den GitHub-Actions-Logs maskiert, Anfragen nutzen Bearer-Authentifizierung über HTTPS und Weiterleitungen werden abgelehnt. Die Action erfasst keine Telemetrie.

Weitere Informationen unter [studiomeyer.io/de/services/rag](https://studiomeyer.io/de/services/rag).

## Entwicklung

Für die lokale Entwicklung ist Node.js 20 oder neuer erforderlich. Die eingecheckte `dist/index.js` ist für die Action-Laufzeit gebündelt. Nutzer des Workflows müssen keine Abhängigkeiten installieren.

```sh
npm ci
npm run build
npm test
```

Die Tests verwenden einen isolierten lokalen MCP-Mock-Server. `npm test` prüft auch, ob die Distributionsdateien einem frischen Build aus dem Quellcode entsprechen.

## Lizenz

[MIT](LICENSE). Die Lizenzen gebündelter Abhängigkeiten stehen in [dist/THIRD_PARTY_LICENSES.txt](dist/THIRD_PARTY_LICENSES.txt).
