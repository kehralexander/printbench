<p align="center">
  <img src="screenshots/logo.svg" width="112" alt="Layerlode logo">
</p>

<h1 align="center">Layerlode</h1>

<p align="center">
  Your 3D printing workspace.<br>
  A self-hosted library for the STL, 3MF, OBJ and PLY files you already have.
</p>

<p align="center">
  <a href="https://github.com/kehralexander/layerlode/releases/latest"><img src="https://img.shields.io/github/v/release/kehralexander/layerlode?label=version&style=flat-square"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-source--available-orange?style=flat-square"></a>
  <img src="https://img.shields.io/badge/runs_on-Docker-2496ED?style=flat-square&logo=docker&logoColor=white">
  <img src="https://img.shields.io/badge/needs-Postgres_only-336791?style=flat-square&logo=postgresql&logoColor=white">
</p>

<p align="center">
  <img src="screenshots/models.png" alt="The Layerlode model library" width="860">
</p>

Point Layerlode at a folder of print files and it turns them into a searchable, visual library: thumbnails, 3D previews, tags, creators, collections, print history and a print queue. Existing libraries are read-only by default. Managed libraries can opt into file changes.

Postgres is the **only** thing it needs. No Redis, no message broker, no Elasticsearch, and no native 3D toolchain to install.

## About this fork

Layerlode started as a fork of [PrintBench](https://github.com/PrintBench/printbench) and has gone its own way since. On top of the original it adds:

- **Single sign-on** with any OpenID Connect provider (Authentik, Keycloak, …), with accounts and roles from the provider's groups, and an SSO-only sign-in page.
- **A print queue that follows the printers.** The worker watches Moonraker, OctoPrint, PrusaLink and KX-Bridge printers, moves requests along as their files start and finish, and can send and start a request on a free printer. The queue can be dragged into order and shows print-time estimates.
- **Live printer status** on the dashboard and its own page, with progress, times, temperatures and the filament loaded in each slot.
- **Automatic print history.** Finished, cancelled and failed jobs are logged with real times, can be rated with a photo, and feed success rates per model, file and material.
- **Spoolman as the filament inventory**, with low-spool warnings in the queue, and a slot's spool changed on the printer, KX-Bridge and Spoolman in one step.
- **Multi-filament requests**, with a colour and spool per tool read from the G-code, checked against what each printer has loaded.
- **Pricing and billing**: cost per print from filament, power, machine time and failure rate; tiered prices; quotes requesters accept on their status page; payments, customer balances and PDF invoices.
- **Status links for requesters**: a page and QR code that needs no account and shows a request's place in the queue and its print as it happens.
- **Sliced plates side by side**: print time, filament per slot, purge, layers and the stops that need someone at the printer, read once from each G-code file, with a panel per plate showing its timeline and footprint on the bed.
- **A print queue grouped by model**: what is on each printer in a card of its own with its progress and the printer's loaded slots, the parts of one model in one card, and one button per row with the rest in a menu.
- **Queue planning**: a proposed order that meets due dates, has prints finish while someone is around to clear the bed and needs fewer spool swaps, compared with the current order before it is applied; and each spool's weight down the queue, so you can see whether the loaded spools last.
- **A model page built around printing**: a strip of sliced plates to pick and send, mesh files grouped into parts with their variants, and the picture and 3D view in a rail that follows the picked file.
- **Slicing at print time**: a queued 3MF is sliced for the printer it is sent to, plate by plate, with print profiles per printer; a slice is only sent to the printer it was made for.
- **Filament matching**: a request for a material and a colour lists the spools that match, closest-looking first, and one click pins the spool to print it in.
- **G-code previews**, adding, renaming and deleting files in an existing model, choosing its thumbnail, and a consistent design across every page.

See the [release notes](docs/releases/v0.19.0.md) for the details and upgrade notes.

## Features

- **Finds your models for you.** Folders become models, with thumbnails rendered for STL, 3MF, OBJ and PLY. Even a 6 GB STL renders without trouble.
- **Fast search that forgives typos.** Filter by tag, creator, licence, format or "never printed". Searches are plain URLs you can bookmark and share.
- **Preview in 3D** right in the browser.
- **Organise your way** with tags (and tag merge), creators, nested collections and a private Liked list.
- **Know your filament stock.** Manage individual spools, weigh remaining filament, and track multi-spool print consumption and costs.
- **Keep a print log.** Record printer, material, settings, rating and notes, and see a success rate per model.
- **A print queue for the household.** Paste a list of things people asked for, one per line, and Layerlode links the ones it recognises.
- **Hand files to your slicer.** Open in Bambu Studio, Creality Print, OrcaSlicer, Snapmaker Orca, PrusaSlicer, Cura or Lychee, and send sliced files to OctoPrint, Moonraker or PrusaLink printers.
- **Import from model sites.** Paste a MakerWorld, Printables or Thingiverse link, or drop in a 3MF and let its embedded details fill in the blanks.
- **Send a model from your browser.** The [Layerlode browser clipper](docs/model-imports.md#browser-clipper) imports the current model page into a library you choose.
- **Share one model by link**, or invite people as viewers, members or admins.
- **Local disk, NAS or S3.** Existing libraries are mounted read-only. Uploads are resumable and ZIPs are extracted for you.
- **Safe by design.** An unmounted NAS never looks like a mass deletion, and your metadata is written next to each model so the database can be rebuilt from disk.

<p align="center">
  <img src="screenshots/model-viewer.png" alt="Previewing a model in 3D" width="425">
  <img src="screenshots/search.png" alt="Searching and filtering" width="425">
</p>
<p align="center">
  <img src="screenshots/print-queue.png" alt="The print queue" width="425">
  <img src="screenshots/print-history.png" alt="Print history" width="425">
</p>
<p align="center">
  <img src="screenshots/dashboard.png" alt="The dashboard" width="425">
  <img src="screenshots/printers.png" alt="Printer status" width="425">
</p>
<p align="center">
  <img src="screenshots/filaments/library.png" alt="Filament spools" width="425">
  <img src="screenshots/diagnostics-health.png" alt="Library health, in dark mode" width="425">
</p>

## Quick start

With Docker and Compose installed, download [compose.yaml](https://github.com/kehralexander/layerlode/releases/latest/download/compose.yaml) into an empty folder. Open a terminal in that folder and run this command.

```bash
docker compose up -d
```

Open <http://localhost:8080>, create your admin account, then create a library for uploads and drop in your first model. Docker pulls the images and Layerlode generates and stores the credentials on first startup.

To index an existing folder, build from source, or host on a domain with Coolify, see the [deployment guide](docs/deployment.md).

## Documentation

The guides live in [docs/](docs/):

|                                                |                                                                      |
| ---------------------------------------------- | -------------------------------------------------------------------- |
| [Deployment](docs/deployment.md)               | Docker Compose, Coolify, NAS, S3, backups, upgrades, troubleshooting |
| [S3 storage](docs/s3-storage.md)               | Libraries and backups on S3 and S3-compatible storage                |
| [Model imports](docs/model-imports.md)         | Importing from model sites, and the browser clipper                  |
| [Model packages](docs/model-packages.md)       | Sidecar files and packages that keep their child models              |
| [Slicing](docs/slicing.md)                     | Print-time slicing with an external slicer                           |
| [Filament catalogue](docs/filament-catalog.md) | The bundled offline filament data                                    |

## Getting help

See [SUPPORT.md](SUPPORT.md) for setup questions, bug reports and private reporting routes.

## Contributing

Bug reports and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers local development setup, the checks CI runs and the handful of rules worth knowing before changing things.

Run `npm run test:unit` for checks without Postgres. The full `npm test` suite and `npm run check` require `DATABASE_URL` and a running, migrated development database; they fail at startup if the variable is missing.

To run from source:

```bash
npm ci
cp .env.example .env
npm run db:up        # Postgres 18 on port 5433
npm run db:migrate
npm run dev          # web on :3000, worker alongside
```

Security vulnerabilities go through [SECURITY.md](SECURITY.md), privately, rather than the issue tracker.

## License

Source-available, not open source: [PolyForm Strict 1.0.0 with additional permissions](LICENSE),
© 2026 Alexander Kehr.

You can run Layerlode for noncommercial purposes, change it privately, and let your household,
friends and family use your instance free of charge (splitting the running costs is fine).
Selling the odd print as a hobby is fine too. Noncommercial organisations such as schools,
charities and makerspaces may use it as well. You can't distribute it or publish a fork of it,
and you can't use it to run a business. You're welcome to send changes back.

Layerlode began as a fork of PrintBench, a project of Owl Media and its contributors under the
MIT License; that notice is kept in [LICENSES/MIT.txt](LICENSES/MIT.txt). Their code stays under
MIT, and so do this fork's versions published before 17 December 2026, up to and including
v0.19.0.
