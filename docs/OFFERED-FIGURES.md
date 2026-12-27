# Offer figures by name

A script can place a person by name:

```ts
reads: { partTypes: ["people.office-man"] },
// …
equipment.place(ctx, { level, type: "people.office-man", at, rotationDeg: 90 });
```

Try it with `npm run example -- people-by-name`.

MutinyBIM lists four people. Their files are about 3 MB each, and aren't in
this repository or in the app. A host keeps them in its own private store and
reads one only when somebody is placed. The file then belongs to the project:
it counts toward the owner's storage once, however many of that person stand
in it. It goes along with a copy, is given to guests who may see the person,
and is freed with the project. These are the rules for imported shapes.

| Name | Who |
| --- | --- |
| `people.casual-woman` | Woman in a T-shirt and jeans |
| `people.office-man` | Man in a blue shirt |
| `people.casual-man` | Man in a denim jacket |
| `people.construction-woman` | Woman in construction clothes |

They come from the Microsoft Rocketbox Avatar Library (MIT, Copyright (c) 2020
Microsoft). The credit is in each file and stays with it.

## Add the files to a server, once

1. Get a folder with the four files. [Make it](../tools/characters/README.md),
   or use one somebody made: the next step checks every file.
2. On the server, or on any computer that has the app's storage settings, run:

   ```bash
   npm run web:offer-files -- /path/to/people
   ```

   It checks each file's size and digest against the list, stores the ones that
   aren't there, and reads them back. Run again, it changes nothing.
   `npm run web:offer-files -- --check` only says what is there. Its first
   line says where the files go: "a folder on this computer" means the settings
   of an app that runs elsewhere are missing.

The app doesn't need a restart. The files go where the app keeps its other
private files: the hosted storage, your bucket, or the data folder. There is no
database change. For projects to keep the files, the app must be able to store
imported shapes, which on hosted uploads needs that feature's migration.

Until the files are there, placing one of the four is refused with the reason,
and nothing changes.

## On your own computer

Point the dev server and the local tool server at the folder:

```bash
MUTINYBIM_FIGURES_DIR=/path/to/people npm run demo
```

Set the same variable for the local tool server. A `figures.json` in the folder
is read as a list of your own.

## Offer your own

A list is data. Anyone who runs a server can offer their own people, robots or
mascots without a change to the code:

```json
{
  "format": "mutinybim-figures",
  "version": 1,
  "figures": [
    {
      "id": "acme.guide",
      "name": "Museum guide",
      "digest": "sha384:…",
      "bytes": 3061965,
      "source": { "title": "Museum guide", "author": "Acme", "license": "CC-BY-4.0" },
      "motions": { "still": "Idle", "walk": "Walk" },
      "head": "Head"
    }
  ]
}
```

- `id` is what a script places. Start it with your own word. The same id in two
  lists means the later one.
- `motions` names the file's own movements, and `head` the bone that follows
  where the figure looks.
- `tools/characters` writes this list with the files.

Name the lists in `MUTINYBIM_WEB_FIGURE_LISTS` (JSON files, by commas), then run
`npm run web:offer-files` with their files. The app reads the lists when it
starts, and one that can't be read stops the start with the reason.

A list holds for everyone on that server. The hosted app has no verified
organizations yet, so it can't offer one list to one organization only. Someone
there can still bring a character into their own project as a file.
