# Instructions for Claude

Several people work on this repository, each with their own Claude session. The sessions cannot
see each other: coordination goes through the repository.

## At the start of a session

1. `git pull` (or `git fetch` and read `git log --oneline -15 origin/main`) to get the others' work.
2. Read [`PROGRESS.md`](PROGRESS.md): work in progress, journal, next steps.
3. Before starting on something, check it is not already "In progress" for someone else. If it
   is, tell the person you are working with before going on.
4. For technical detail on a part of the code, read the matching section of
   [`research/APPROACH.md`](research/APPROACH.md).

## Before each commit

- Update `PROGRESS.md` **in the same commit**:
  - add an entry at the top of the **Journal** (date, the person's first name, what was done,
    what the other person needs to know);
  - update **In progress** (add or remove your row) and **Next steps**.
- A technical decision backed by measurements goes in `research/APPROACH.md`, not in
  `PROGRESS.md`: in the journal, just point to the section.
- Keep entries short. Do not paste the whole commit message.

## Conflicts on PROGRESS.md

If two people edited `PROGRESS.md` at the same time, keep both journal entries (in date order)
and merge the tables by hand. Never delete the other person's entry.

## Pointers

- Run locally: `python serve.py`, then http://localhost:5173 (see README.md).
- Game code: `src/`. Tools and benchmarks: `research/` (see research/README.md).
- Everything in the repository is written in English.
