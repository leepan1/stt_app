# Stammtisch-Kasse

Eine kleine PWA (Progressive Web App) zur Verwaltung der Stammtisch-Kasse:
Anwesenheit, Umlagen, Strafen, Ausflüge, Einzahlungen und Kontostand —
komplett offline im Browser, ohne Server und ohne Anmeldung.

## Aufbau

```
index.html      Grundgerüst: Header, Tab-Leiste, Mountpunkt <main id="app">
css/style.css   Styling (mobil-first, Dark-Header, Cards)
js/app.js       Die komplette App: Datenmodell, Berechnungen, alle Views
sw.js           Service Worker für Offline-Fähigkeit (Cache-Version wird
                pro Änderung erhöht, aktuell v24)
manifest.json   PWA-Manifest (Name "Kasse", standalone, SVG-Icon)
icons/icon.svg  App-Icon
```

Die ganze Logik steckt in `js/app.js` (~1950 Zeilen, Vanilla JS ohne
Abhängigkeiten, keine Build-Step nötig — Dateien einfach von einem
statischen Webserver ausliefern).

## Bedienung (Tab-Leiste)

Antippbare Zeilen (Treffen, Ausflüge) tragen rechts ein **›** — das öffnet
die Detailansicht. Die Knöpfe „Ändern“ und „×“ wirken nur auf die Zeile
selbst (Bearbeiten bzw. Löschen).

| Tab | Funktion |
|---|---|
| **Überblick** | Kontostände aller Aktiven, offene Schulden, Guthaben, ausstehender Bank-Überweisungsbetrag (mit Aufschlüsselung), Überweisungs-Historie (auch Ausflug-Überweisungen), nächster Stammtisch-Termin (letzter Freitag im Monat, automatisch berechnet) |
| **Treffen** | Treffen mit Datum, Umlage, Typ (Treffen / Weihnachtsfeier / Ausflug) und Anwesenheit je Person (Vorauswahl: fehlt; Roman: entschuldigt). Saldo-Vorschau je Person (rot = muss zahlen, grün = Guthaben) und „bezahlt"-Abhaken, das den gesamten fälligen Betrag (Rückstände + dieses Treffen) als Einzahlung bucht. Unter „Speichern" läuft die Summe der abgehakten Beträge mit (so viel Bargeld muss da sein). Ort-Rotation ("wer bestimmt") |
| **Ausflüge** | Jahresausflug organisieren: Organisation auslosen, Abhebungen von der Bank, Überweisungen für Verkehr/Hotel (geplant/überwiesen), Ausgaben (wer hat vorgestreckt), Rest/Fehlbetrag, Fehlbetrag auf Mitglieder verteilen; Ziel jederzeit nachträglich änderbar |
| **Zahlungen** | Einzahlungen und Auslagen (jemand hat für alle vorgezahlt, z. B. Weihnachtsfeier) |
| **Leute** | Mitglieder anlegen/aktiv schalten, Detailansicht mit Saldo, Fehlterminen, Historie; Start-Saldo (Bestandsschuld oder Guthaben vor App-Start) |
| **Mehr** | Umlage & Strafbetrag einstellen, Backup exportieren/importieren, alles zurücksetzen. Unten steht der „Stand" (Datum/Uhrzeit der letzten Änderung, Konstante `BUILD_STAMP` in `js/app.js`) — wird vor jedem Push aktualisiert und zeigt auf dem Handy, ob das neue Update schon angekommen ist |

## Wie gerechnet wird

Alle Beträge in Cent-genau gerundet (2 Nachkommastellen), Anzeige als
Euro via `toLocaleString('de-DE')`.

**Geschuldet pro Person** (`owedByMember`, app.js:201):

```
je Treffen:
  anwesend oder entschuldigt  ->  Umlage des Treffens
  unentschuldigt gefehlt      ->  Umlage + Strafe (Einstellungen)
  nicht eingetragen           ->  nichts
+ Sonderumlagen (z. B. verteilter Ausflug-Fehlbetrag)
```

**Gezahlt pro Person** (`paidByMember`, app.js:216):

```
Einzahlungen + Auslagen + vorgestreckte Ausgaben bei Ausflügen
```

**Saldo** (`balanceOf`, app.js:226):

```
Saldo = Start-Saldo + Gezahlt - Geschuldet
```

Negativ = die Person schuldet dem Stammtisch, positiv = der Stammtisch
schuldet ihr.

**„bezahlt"-Haken** (`amountDue`): bucht alles, was die Person bis zum
Datum des Treffens schuldet, inklusive des Treffens selbst und abzüglich
Guthaben. Danach steht der Saldo auf 0 (oder es bleibt Restguthaben).
Der Betrag steht im Formular neben dem Haken. Beim Bearbeiten bleibt
ein schon gebuchter Betrag erhalten. Ältere Daten, bei denen nur die
Umlage gebucht wurde, werden beim Laden/Import einmalig korrigiert
(`migratePaidInFull`, Merker `settings.paidInFull`).

**Kassen-/Bank-Logik:**

- `totalCash()` — Summe aller Einzahlungen (alles eingenommene Bargeld,
  inkl. der über die „bezahlt"-Haken gebuchten Beträge)
- `pendingTransfer()` = Einzahlungen − bereits überwiesene Beträge → der
  Betrag, der noch zur Bank soll. Ausflug-Abhebungen sind rein informativ
  und ändern weder diesen Betrag noch den Bankstand (der wird wegen
  Gebühren, Zinsen usw. immer manuell gepflegt). Alles
  eingenommene Bargeld muss aufs Konto; Guthaben oder Schulden der
  Mitglieder mindern den Betrag nicht.
- Ausflug-Überweisungen: Kosten wie Verkehr oder Hotel werden am Ausflug
  erfasst, zunächst als geplant. Per Klick auf „überwiesen" (oder Haken
  im Formular) gilt die Überweisung als abgeflossen und taucht in der
  Überweisungs-Historie im Überblick auf („→ Hotel · Ausflug …"). Das
  ist ein eigener Kreis (Sparbuch → Planer) und berührt „Noch zu
  überweisen" der Stammtisch-Kasse nicht.
- Ausflug: `rest = abgehoben + vorgestreckt − ausgaben`. Ist `rest`
  negativ (Fehlbetrag), kann er per Klick auf die gewählten Mitglieder
  verteilt werden: Betrag / Anzahl, auf 2 Stellen gerundet; das letzte
  Mitglied bekommt den Restbetrag, damit nichts durch Rundung verloren
  geht. Jeder Anteil landet als Sonderumlage in `state.dues` und taucht
  damit im Saldo auf.

**Ausflug-Abrechnung im Detail:** eine eigene Rechnung je Ausflug, getrennt
von der Stammtisch-Kasse. Sie zeigt, ob das Geld für den Ausflug gereicht hat.

| Beispiel | |
|---|---|
| Abgehoben (Bargeld von der Bank) | 500 € |
| + vorgestreckt (Rambo zahlt Getränke selbst) | 80 € |
| − Kosten (Essen 450 € + Getränke 80 €) | −530 € |
| **= Rest** | **50 €** |

- Kosten sind alle eingetragenen Ausgaben, auch die vorgestreckten.
- Vorgestrecktes wird der Person im Saldo gutgeschrieben.
- Ein positiver Rest wird nicht automatisch verbucht. Kommt er zurück auf
  die Bank, nur den Bankstand anpassen und nicht als „Überweisung zur
  Bank" erfassen, sonst wird „Noch zu überweisen" zu niedrig.
- Überweisungen direkt vom Konto (z. B. Hotel) sind nicht Teil dieser
  Rechnung. Nur unter „Überweisungen" eintragen, nicht zusätzlich als
  Ausgabe, sonst entsteht ein falscher Fehlbetrag.

**Ort-Rotation** (app.js:317): aktive Mitglieder bilden eine Reihenfolge,
der Zeiger zeigt auf den nächsten "Bestimmer" (wer den Ort aussucht).
Nach dem Treffen rückt der Bestimmer ans Ende. Wird jemand anderes
eingetragen, wandert auch dieser ans Ende — so gibt es keine doppelten
Züge.

## Datenspeicherung

- **Primär: IndexedDB** (Datenbank `stt-kasse`, Store `kv`, Schlüssel
  `state`). Das gesamte `state`-Objekt liegt als ein Eintrag vor; `save()`
  schreibt debounced (gebündelt).
- **Fallback: localStorage** (Schlüssel `stt-kasse-v1`), falls IndexedDB
  nicht verfügbar ist (z. B. privater Modus). Alte localStorage-Daten
  werden beim Start automatisch nach IndexedDB migriert.
- Beim Start fragt die App persistenten Speicher an
  (`navigator.storage.persist()`), damit der Browser die Daten nicht
  unter Speicherdruck löscht.
- `normalizeState()` ergänzt fehlende Felder und migriert alte
  Datenformate (z. B. `attendees`-Array → `attendance`-Objekt).

## Offline & Cache

Der Service Worker (`sw.js`) cached alle App-Dateien bei der Installation
und bedient GET-Anfragen nach dem Stale-While-Revalidate-Prinzip: erst
Cache, parallel Netz — die Antwort aktualisiert den Cache für den
nächsten Start. Offline funktioniert dadurch alles außer dem allerersten
Aufruf. Bei Änderungen an den Dateien die `CACHE_NAME`-Version
hochzählen (z. B. von v13 auf v14), sonst sieht man die alte Version.

## Backup

Daten liegen nur **in dem jeweiligen Browser/Gerät** — es gibt keinen
Server. Deshalb unter *Mehr → Backup* regelmäßig als JSON-Datei
exportieren (z. B. in eine Chat-Gruppe schicken). Die Export-Datei heißt
`stt_app_backup_<yyyy-mm-dd>.json` (Datum des Exporttags). Nach jedem
gespeicherten Treffen wird automatisch eine solche Backup-Datei
heruntergeladen (gleicher Tag = gleicher Dateiname; der Browser hängt
bei Wiederholungen `(1)`, `(2)` … an). Die App merkt sich das Datum der
letzten Sicherung und warnt ab 30 Tagen bzw. wenn nie exportiert wurde.
Import überschreibt nach Rückfrage alle vorhandenen Daten.

Der Ordner `backups/` ist für lokale Sicherungen gedacht und steht in der
`.gitignore`, damit Namen, Kontostände und IBAN nicht im Repository landen.

## Datenmodell (Auszug)

```js
members:   { id, name, active, initialBalance }
meetings:  { id, date, title, amount, type, attendance: { memberIds: 'present'|'excused'|'absent' }, ... }
payments:  { id, memberId, amount, date, note, meetingId? } // meetingId: per „bezahlt"-Haken gebucht
advances:  { id, memberId, amount, date, note }   // Auslagen
trips:     { id, date, title, withdrawals, expenses, bankTransfers, distributed }
transfers: { id, date, amount, kind: 'deposit' }  // zur Bank überwiesen
dues:      { id, memberId, amount, date, tripId } // Sonderumlagen
rotation:  { order: [memberIds], pos }
settings:  { dues, penalty, bankBalance, lastBackup, paidInFull }
```

Standardwerte: Umlage 30 € pro Treffen, Strafe 30 € je unentschuldigtem
Fehlen (in *Mehr* änderbar; gilt für neue Treffen bzw. global für die
Strafe).
