# Slicing at print time

A 3MF waits in the queue; G-code lands on the printer. PrintBench slices the
3MF for the printer it is about to go to, with that printer's profiles, at the
moment someone presses Print. This is for easy, uncomplicated prints. For
anything that needs care (supports painted by hand, modifiers, odd materials),
slice in the desktop slicer and queue the G-code.

This document has four parts: what others have done (and why we did not copy
it), the plan, how to run it, and what was verified.

## 1. Prior art (researched 2026-12-06)

| Project                                                                                             | What it does                                                                                                                                                  | Why not as-is                                                                                                                          |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| [Bambuddy slicer API](https://wiki.bambuddy.cool/features/slicer-api/)                              | Self-hosted print manager with an optional Orca/Bambu Studio CLI sidecar; returns a job id and polls. Its fork of orca-slicer-api flattens `inherits` chains. | The closest blueprint. Bambu-focused; the sidecar is AGPL code we would ship.                                                          |
| [AFKFelix/orca-slicer-api](https://github.com/AFKFelix/orca-slicer-api)                             | TypeScript REST wrapper around the Orca CLI in Docker (raw G-code, `.gcode.3mf` or ZIP out).                                                                  | AGPL, "still in development", only Orca 2.3 verified.                                                                                  |
| leolobato/orcaslicer-headless, escalopa/orcaslicer-api, mgomezdev/laminus, zvakanaka/orcaslicer-web | Small Docker + REST wrappers around the Orca CLI, some under `xvfb-run`.                                                                                      | Hobby-grade. Useful as Dockerfile references only.                                                                                     |
| [Kiri:Moto](https://github.com/GridSpace/grid-apps) (MIT)                                           | A real slicer in JavaScript that runs in the browser. SimplyPrint uses it in its cloud.                                                                       | No Kobra 4 / Kobra X profiles, no `G9111` start convention, no ACE tool-change code. We would be maintaining printer profiles by hand. |
| Orca WASM ports (OrcaWeb, DolphinSlicer, FarmSlicer, OrcaSlicerNeo)                                 | libslic3r compiled to WebAssembly; real in-browser Orca.                                                                                                      | AGPL code in the web bundle, 9–29 MB of WASM, needs SharedArrayBuffer/COOP+COEP, one maintainer each, behind upstream.                 |
| [cura-wasm](https://github.com/Cloud-CNC/cura-wasm)                                                 | CuraEngine in WASM.                                                                                                                                           | Archived since 2021, STL only.                                                                                                         |
| OctoPrint-InternalSlicer, OctoPrint's Cura/Slic3r plugins                                           | Server-side slicing inside OctoPrint.                                                                                                                         | Stale, PrusaSlicer 2.6, no Kobra profiles.                                                                                             |
| [Printago](https://printago.io/blog/orca-slicer-cli-reference) (commercial)                         | Cloud slicing on top of the Orca/Bambu CLIs.                                                                                                                  | Not self-hosted. Their CLI reference is the best documentation there is.                                                               |

Mainsail, Fluidd, Obico, Spoolman and Manyfold do not slice.

What we checked on this machine (Anycubic Slicer Next 2.0.0.5 and OrcaSlicer
2.5.3, both from Flathub-style flatpaks):

- **Anycubic Slicer Next is an OrcaSlicer fork with the same CLI**, and it is
  the only slicer that ships official profiles for _both_ printers here:
  `Anycubic Kobra 4 {0.25,0.4,0.6,0.8} nozzle` and `Anycubic Kobra X …`. Its
  vendor JSONs are already flat (`"inherits": ""`).
- Upstream OrcaSlicer has had the Kobra X since 2.4.0; the Kobra 4 is an open
  pull request (#17532). Orca 2.5 also packs its profiles into `.opc` blobs, so
  they cannot be read from the install directory.
- PrusaSlicer has no Kobra 3/S1/X/4 profiles. Not a fit.
- **The CLI slices headless.** No display, no xvfb: a 20 mm cube for the Kobra X
  took under a second.

  ```
  AnycubicSlicerNext --load-settings "machine.json;process.json" \
    --load-filaments filament.json --slice 1 --outputdir out model.3mf
  ```

  writes `out/plate_1.gcode` and `out/result.json` (`return_code` 0 is success).

- Re-slicing a 3MF made for the Kobra X with Kobra 4 profiles works; the
  loaded profiles win over the ones saved in the 3MF.
- The G-code starts with Anycubic's `G9111 bedTemp=… extruderTemp=…` macro
  (the firmware does heat, level and purge itself), carries
  `; printer_model = Anycubic Kobra X` in its config block and a `; paint_info`
  header line, which is what KX-Bridge reads to map tools to slots.
- **Headless slicing writes no thumbnails.** The printer shows no preview; the
  print is not affected.

### Licensing

OrcaSlicer, Anycubic Slicer Next, every WASM port and the REST wrappers above
are AGPL-3.0. PrintBench runs the slicer as a **separate, unmodified program**
(an aggregate, like calling `ffmpeg`), never imports, links or bundles it, and
does not ship it in its images. You install the slicer yourself and point
PrintBench at it.

## 2. The plan

From a 3MF in the library to G-code on the printer, plates included:

```mermaid
flowchart TD
  subgraph library[Library and analysis: worker]
    file[Hub.3mf] -->|scan| analyze[file.analyze]
    analyze -->|reads Metadata/model_settings.config| plates[(model_files.plates<br/>P1, P2, P3)]
    sweep[maintenance sweep, every 15 min] -->|older files, stale plates_version| plates
  end

  subgraph queueing[Queueing: web]
    queue[Model page: Queue] --> multi{more than<br/>one plate?}
    multi -->|"yes, 'One request per plate' ticked"| perPlate[one request per plate<br/>Hub · Plate 1 / 2 / 3]
    multi -->|no| whole[one request, plate = null]
    whole -->|multi-plate: send panel offers only<br/>'Split into N requests'| perPlate
  end
  plates -.-> multi

  subgraph send[Send & start: per request]
    perPlate --> fit{which printers fit?}
    fit -->|sliced already| bound[only the printer<br/>it was sliced for]
    fit -->|not sliced| profiles[printer with slicing set up:<br/>pick print + filament profile]
    fit -->|G-code from the library| model[printers of the model<br/>it names]
    profiles --> sliceRow[(print_slices: queued<br/>plate = 2, host = Kobra X)]
  end

  subgraph slicing[Slicing: worker, one at a time]
    sliceRow --> job[print.slice]
    job --> reread[read the plates again:<br/>the file may have changed]
    reread --> cli["AnycubicSlicerNext --slice 2<br/>machine + process profiles,<br/>one filament per tool in the request's colours"]
    cli --> check{G-code written, and its<br/>printer_model matches?}
    check -->|yes| stored[(Hub_p2_id.gcode<br/>+ time and grams estimate)]
    check -->|no, or the slicer crashed| failed[slice failed:<br/>the slicer's reason shown]
  end

  stored -->|send panel polls every 2 s| protocol{printer protocol}
  bound --> protocol
  model --> protocol
  protocol -->|KX-Bridge: Kobra X| kx[upload with print=false<br/>→ slot picker → start with<br/>filament assignments]
  protocol -->|Moonraker: Kobra 4| moon[upload and start]

  kx --> tracker
  moon --> tracker
  tracker[printer watcher sees<br/>Hub_p2_id.gcode printing] -->|slice → request| printing[Printing on Kobra X · part 2 of 3<br/>→ print history against the 3MF,<br/>counts toward the quantity]
```

The rules it enforces: a project with several plates is never sliced whole; a
slice goes only to the printer it was made for (slicing again for another
printer stays possible); and each plate has its own slice, so two plates can
print on two printers at once.

Where the work happens follows the repo's invariants: the web tier does no
heavy I/O, domain rules live in `packages/`.

```
browser ── "Slice & start on Kobra X" ──► web action
                                           │ creates print_slices row (queued),
                                           │ binds it to the request, enqueues print.slice
                                           ▼
                                        worker ── copies the 3MF to a temp dir
                                           │      writes the printer's flattened profiles
                                           │      runs the slicer CLI (one at a time)
                                           │      checks the G-code is for that printer
                                           │      stores DATA_DIR/sliced/<id>.gcode
                                           ▼
browser polls the slice ── done ──► the usual Send & start (KX-Bridge slot choice included)
```

### Profiles per printer

- The worker scans `SLICER_PROFILES_DIR` (a slicer's `resources/profiles`) on
  boot and publishes a **catalogue** to the `slicer_catalog` table: every
  instantiable machine, process and filament profile, with the machines each
  process and filament is compatible with. The web reads the catalogue; it never
  touches the slicer's files.
- Each printer (`print_hosts`) gains:
  - `printer_model`, e.g. `Anycubic Kobra X`, as slicers write it into G-code.
    Filled in from the machine profile, editable for printers that are never
    sliced for.
  - `slicing`: the machine profile, a default process profile and a default
    filament profile. Picked on the Printers admin page.
- At slice time the process (layer height preset) and filament profile can be
  changed from the defaults, limited to the ones compatible with the machine.
- `inherits` chains are resolved by PrintBench (own code, `packages/core`) and
  each profile is written to the work dir flattened, because a preset the CLI
  cannot resolve silently falls back to PLA defaults.

### Printer-aware queue

The rule lives in `packages/core/src/slicing/printer-fit.ts`:

| What the request points at                     | Which printers it may go to                                                                |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| a slice PrintBench made                        | **only the printer it was sliced for**. Re-slicing for another printer replaces the slice. |
| G-code (from the library) with `printer_model` | printers with the same model, or with no model set; never a printer of a different model   |
| an unsliced 3MF                                | any printer with slicing set up ("Slice & print"); never sent unsliced                     |

No printer we talk to (OctoPrint, Moonraker, PrusaLink, KX-Bridge) prints a
3MF, so a 3MF with no printer set up for slicing has nowhere to go: the row says
"No printer can take it" and why, instead of uploading a file the printer then
refuses.

The row shows "Sliced for Kobra X" (or "Slicing…", or the error). The queue
planner keeps a sliced request on its printer, and G-code made for one model on
printers of that model. When none of those printers is being watched, it plans
the request anyway rather than dropping it from the plan.

The printer tracker matches a running job to its request by file name. A
slice is uploaded under a name of its own (`<file>_<8 hex>.gcode`), and the
tracker looks slices up by that name, so a sliced print still moves its request
along, lands in the history against the 3MF and counts towards the quantity.

### What a slice is

A `print_slices` row: the source file, the request, the printer, the three
profiles used, the status (`queued`, `slicing`, `done`, `failed`), the slicer's
error, and once done the stored G-code with the slicer's estimate, filament
weight and `printer_model`. A request points at its current slice
(`print_requests.slice_id`); slicing it again deletes the old slice and its
G-code. A finished slice fills the request's time estimate when nobody gave one.

Filaments: the slicer is given **one filament profile per tool** the 3MF uses
(read from `Metadata/project_settings.config`), each carrying the colour the
request asks for on that tool, else the 3MF's own. Given fewer, the extra tools
keep the 3MF's original profiles and `paint_info` comes out empty, which breaks
KX-Bridge's slot mapping. A bare 3MF (no plates of its own) and STL/OBJ are
arranged on the plate (`--arrange 1`); a project keeps its layout.

### Projects with several plates

OrcaSlicer, Bambu Studio and Anycubic Slicer Next save several build plates in
one 3MF, and their CLI slices one plate per run (`--slice N` writes
`plate_N.gcode`; a plate that does not exist is "Invalid parameters"). A plate
is one print, so it is one request:

- The worker reads the plates from `Metadata/model_settings.config` when it
  analyses a 3MF (`model_files.plates`; empty plates are left out, the slicer
  refuses them). `plates_version` brings older files in on the maintenance
  sweep, and a slice reads them afresh before it runs.
- Queueing a multi-plate 3MF from the model page makes **one request per
  plate** by default ("Organiser · Lid", or "· Plate 2" when the plate has no
  name). A request queued whole is split from its menu or from the send panel,
  which will not slice it until it is.
- `print_requests.plate` picks the plate that is sliced; the slice records it
  and its G-code is named `<file>_p<N>_<id>.gcode`, so the tracker still finds
  the request. Each plate is sliced for, sent to and bound to a printer on its
  own, so two plates can print on two printers.
- Splitting drops the slice, the time estimate and the filament grams, which
  were for the whole project, and asks for a new quote. Re-linking a request to
  another file clears its plate.

### Failure handling

- A slice that fails (bad geometry, an empty plate, profile missing, timeout)
  is marked `failed` with the slicer's own message; it is **not** retried, a
  slicer that failed once fails again.
- A slicer that crashes (a signal, or exit 128+N through flatpak) is reported as
  a crash with a pointer to the desktop slicer. Seen with Anycubic Slicer Next
  2.0.0.5 on a project with variable layer heights (exit 139 on every plate).
- The output is checked before it is accepted: non-empty, and its
  `printer_model` matches the machine profile's. This catches the silent
  fall-back to defaults.
- One slice at a time (`concurrency: 1`): slicing is CPU- and memory-heavy and
  the worker is shared with scans and thumbnails.
- Temp directories are removed in `finally`.
- A slice left in `slicing` by a worker that died is taken again after 30
  minutes; a job delivered twice slices once.

### Out of scope, on purpose

- Picking plates ad hoc on a whole request (it is split instead), arranging,
  supports painted in PrintBench, per-object settings. The 3MF carries what it carries.
- Thumbnails in the sliced G-code (headless CLI renders none).
- Bundling a slicer in the Docker images (licensing, and a 300 MB GUI app in a
  worker image).

## 3. Running it

Set three variables for the **worker**:

| Variable              | Example                                                                                        |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| `SLICER_COMMAND`      | `/opt/AnycubicSlicerNext/AnycubicSlicerNext` (split on spaces; no quoting)                     |
| `SLICER_PROFILES_DIR` | `/opt/AnycubicSlicerNext/resources/profiles`                                                   |
| `SLICER_WORK_DIR`     | optional, defaults to `<tmp>/printbench-slicing`; the slicer must be able to read and write it |
| `SLICER_TIMEOUT_SEC`  | optional, default 600                                                                          |

With the flatpak on a workstation:

```bash
SLICER_COMMAND="flatpak run --filesystem=/tmp/printbench-slicing --command=/app/bin/AnycubicSlicerNext com.anycubic.AnycubicSlicer"
SLICER_PROFILES_DIR=/var/lib/flatpak/app/com.anycubic.AnycubicSlicer/current/active/files/share/AnycubicSlicerNext/resources/profiles
SLICER_WORK_DIR=/tmp/printbench-slicing
```

In a container (Docker, Kubernetes), flatpak does not work: it needs its own
sandbox and a GNOME runtime. `docker/slicer/Containerfile` extends a released
worker image with the slicer instead, and `.gitlab-ci.yml` builds it:

- The slicer comes from an AppImage repack of Anycubic's Ubuntu `.deb`
  ([MineTech13/anycubic-slicer-next](https://github.com/MineTech13/anycubic-slicer-next/releases)),
  pinned by SHA256 in `docker/slicer/versions.env` and unpacked without being
  run. Anycubic's own APT repository has answered 403. 2.0.0.5 is
  byte-identical to the official build.
- The binary links GTK 3, WebKitGTK 4.1 and GStreamer. Without a display they
  still have to load, so the image installs them; the build fails if one is
  missing, or if the CLI lost a flag `run-slicer.ts` passes.
- It runs as the image's `app` user with a read-only root filesystem, no
  network and no display. A plate of a three-plate project peaked at about
  400 MiB; the image is about 0.9 GB larger than the plain one.
- **Keep the image private.** It carries Anycubic's AGPL slicer and closed
  libraries. CI refuses to push while the project's container registry can be
  pulled anonymously, and never overwrites a published tag (bump
  `IMAGE_REVISION` for a Containerfile-only change).

Point only the worker at the result; `SLICER_COMMAND` and
`SLICER_PROFILES_DIR` are set in the image.

Then, on **Admin → Printers**, edit each printer: pick its machine profile
(the printer model fills in) and the default process and filament.

Printing: in the queue, **Send & start** on a 3MF request offers
"Slice & start on <printer>" for every printer with slicing set up. Pick the
profiles (defaults pre-selected), and the panel waits for the worker, then sends
and starts the G-code the usual way, KX-Bridge slot choice included. Closing the
panel leaves it slicing; the row says when it is done and "Start on <printer>"
sends it.

## 4. Verified

On 2026-12-06, with Anycubic Slicer Next 2.0.0.5 (flatpak) and the worker's own
slice handler against a real database: a two-colour Kobra X project was sliced
for a Kobra 4 and for a Kobra X. Each G-code named its own `printer_model`,
carried the request's two colours in `paint_info`, took under a second for a
small model, and the request could then be sent to that printer only.

The same day, through the browser against `npm run dev` with the slicer set
up, and two stand-in printers on localhost that recorded what they were sent (a
KX-Bridge for the Kobra X, a Moonraker for the Kobra 4):

- Admin → Printers: picking "Anycubic Kobra X 0.4 nozzle" filled in the
  printer model and the default print and filament profiles.
- Queue → Send & start → "Slice & start on Kobra X" → profiles → the panel
  waited for the worker, then KX-Bridge's slot picker came up ("Print from
  which slot?"). Start uploaded `two_<id>.gcode` with `print=false` and started
  it with both tools on the chosen slots; the G-code named the Kobra X and
  carried the request's colours.
- The same for the Kobra 4 over Moonraker, which uploaded and started at once.
- The printer watcher then showed each request "Printing on <printer>", from
  the slice's file name.
- A request sliced for the Kobra X offered only the Kobra X to send to, plus
  "Slice & start on Kobra 4" and "Slice again for Kobra X". Unit and
  integration tests (`packages/core/src/slicing/*.test.ts`, contract
  `core/slicing`, scenario `PRINTER-002`) cover the profile resolution, the
  printer-aware rule, the CLI runner against a stand-in slicer, and the slice
  records.

Plates, the same day and the same way, with a three-plate Kobra X project
(`KX-2in1hub-0317.3mf`): the scan's analysis read its three plates; the model
page's queue dialog offered "One request per plate (3)" and queued "Hub · Plate
1" to "· Plate 3" in order; a request queued whole offered only "Split into 3
requests" in its send panel and split in place. Plate 2 was then sliced for the
Kobra X: the G-code's header named `"plate_index":2`, it was uploaded as
`KX-2in1hub-0317_p2_<id>.gcode` and started, and the queue showed that plate
printing as part 2 of 3. Scenario `PRINTER-003` covers the split and the
plate-bound slice.
