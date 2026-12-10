# Dangerous commands need one of two confirmation tiers

The CLI is widening to cover the whole OpenProject API v3, including the deletes and access changes it refused until now (`user delete`, attachment delete). Agents call it non-interactively, so a y/n prompt is no safety at all; the gate has to live in the command line itself.

## Decision

**A dangerous command is chosen by rule, not case by case**: every command that sends a DELETE, every command that revokes access or changes another person's account (lock or unlock a user, remove a membership, change roles or admin status), and every bulk change. One exemption, by maintainer decision on 2026-12-10: a DELETE that only undoes the caller's own reversible personal state, such as `project unstar` or `wp unwatch`, is not dangerous; deleting data is. Such an operation keeps tier `none` in the ledger and states why in its `exempt` field. The exemption covers only the caller's own state: `wp unwatch --user` naming someone else removes another person's watch and needs `--yes`, while the ledger entry stays `none` with the condition stated in `exempt`.

**A bulk change**, by maintainer decision on 2026-12-10, is a change that modifies or deletes many existing records in one call where those records belong to others or are hard to undo. Creating records (such as `wp create --stdin`) and marking the caller's own notifications read or unread (one or many) are not bulk changes and stay tier `none`.

**Each dangerous command needs one of two tiers**, recorded per endpoint in the coverage ledger (ADR-0008) and checked by a test:

- **`--yes`** for deletes with a narrow blast radius: a work package, time entry, attachment, relation, comment, reminder, file link. Amended on 2026-12-10: removing a project membership (`project member remove`) is also tier `--yes`; the person loses access to one project, and adding the membership back restores it.
- **`--confirm <exact id or name of the target>`** for deletes and changes with a wide blast radius: a project, portfolio, program, user, group, or storage, locking a user, removing admin status. Typing the target back makes a wrong id fail instead of destroying the wrong thing.

**Without the flag nothing is written.** The command reads only what it needs to describe the blast radius (descendants, members, attached files), prints that preview, and exits with the closed error code `CONFIRMATION_REQUIRED`. No write leaves without the flag, terminal or not.

**Existing commands follow the same rule**, as a breaking change in the 0.x line: `wp delete` and `time delete` refuse with `CONFIRMATION_REQUIRED` instead of `USAGE_ERROR`, and `project delete` moves from `--yes` to `--confirm`; given `--yes`, it refuses with a hint naming `--confirm`.

## Considered options

- **An interactive prompt** was rejected: agents and CI have no terminal, and a prompt that is skipped when stdin is not a TTY is no gate.
- **`--yes` for everything** was rejected: a mistyped project id with `--yes` deletes the wrong project; repeating the target's name catches exactly that mistake.
- **Keeping the refusals of ADR-0001's Consequences** (`user delete`, attachment delete refused outright) was rejected by maintainer decision: the CLI aims to cover the whole API, with confirmation as the safety instead of absence.
