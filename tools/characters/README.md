# Characters from other programs

This tool turns a folder of FBX characters into the files MutinyBIM keeps
characters in, with the list a host offers them from. `rocketbox.json` is the
recipe for the four people this project offers by name. They come from
[Microsoft Rocketbox](https://github.com/microsoft/Microsoft-Rocketbox)
(MIT, Copyright (c) 2020 Microsoft).

Neither the downloads nor the files made from them go in this repository. A
host keeps them in its own store. See
[Offer figures by name](../../docs/OFFERED-FIGURES.md).

## Make the four people

Get only the folders the recipe names, at the revision it names (about 420 MB
is fetched):

```bash
git clone --filter=blob:none --no-checkout https://github.com/microsoft/Microsoft-Rocketbox rocketbox
cd rocketbox
git sparse-checkout set --no-cone \
  '/Assets/Avatars/Adults/Female_Adult_08/' '/Assets/Avatars/Adults/Male_Adult_08/' '/Assets/Avatars/Adults/Male_Adult_12/' \
  '/Assets/Avatars/Professions/Construction_Female_01/' \
  '/Assets/Animations/all_animations_max_motextr_static/[fm]_idle_breathe_01.max.fbx' \
  '/Assets/Animations/all_animations_max_motextr_xy/[fm]_walk_neutral.max.fbx'
git checkout 0943055db6ec570bcef9f2c8b41c9e5467c808f9
cd ..
```

Then, from this repository, after `npm ci`:

```bash
node --import tsx tools/characters/convert.ts tools/characters/rocketbox.json --from ../rocketbox --to ../people
```

It takes under a minute and writes four files, each named by its digest, and
`figures.json`. The digests must be those in
`packages/bim-library/src/builtin/people.ts`. If one isn't, something in the
recipe, the tool or a package it uses has changed: look at the new person in a
walk before you change the list.

## Add someone

Add an entry to a recipe: an id, a name, the character's folder, and a
movement for standing and one for walking. Then:

1. Look at every picture for brands, logos, labels and lettering, and cover
   each with `cover`. `at` and `size` are shares of the picture's width and
   height, from its upper left corner. `from` lays cloth from somewhere else
   over the mark. Without it, the mark is filled with the color round it.
2. Convert, and look at the person from the front, the back and close to.
3. Add its entry from `figures.json` to the list.

## What it does to the pictures

- How strongly a surface shines becomes how rough it is. A shine's brightest
  point falls with the fourth power of roughness, and cheeks are set to 0.55.
- Colors keep 2048 pixels a side, body bumps 2048, a head's bumps 1024, hair
  1024 and shine 512. The app draws bumps and shine smaller on an ordinary
  laptop.
- Hair keeps the color under its clear parts, so no pale edge shows.
- A bump picture with its green the other way up is turned.
