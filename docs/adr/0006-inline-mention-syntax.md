# Inline `@{...}` syntax for mentions; bare `@word` stays plain text

OpenProject treats `@Display Name` in raw markdown as plain text: a real mention that links the principal and triggers a notification requires an explicit `<mention class="mention" data-id="..." data-type="user|group" data-text="@...">@...</mention>` tag. Callers writing comments or descriptions expect name resolution like every other user-taking flag, without hand-writing HTML or breaking existing markdown that contains `@` characters.

## Decision

**Explicit inline `@{<name|id|me>}` syntax.** Mention resolution runs on `wp comment`, `wp comment-edit`, `wp create --description` (including `description` in `wp create --stdin`), and `wp update --description`. Custom fields and `wp attach --description` are out of scope.

- **Same identifier contract as other user flags.** Each `@{...}` token accepts an exact display name, a numeric id, or `me` (case-insensitive) — never a login. `@{me}` resolves via `/api/v3/users/me` (`data-type="user"`) and needs no project context. Names and numeric ids resolve against the project's stored members metadata (with one automatic refresh on miss), supporting both `User` (`data-type="user"`) and `Group` (`data-type="group"`). Unknown, ambiguous, or `Placeholder` targets fail before any write with `USAGE_ERROR`.
- **Safe markdown boundaries.** Tokens inside inline code spans (`` `...` ``) and fenced code blocks (```` ``` ```` / `~~~`) are left untouched. Outside code, `\@{...}` unescapes to literal `@{...}`. Empty or whitespace-only `@{}` is a `USAGE_ERROR`; an unclosed `@{` without `}` on the same line stays literal text. Bare `@word` is never rewritten.
- **Lazy project context.** Text with no mentions requiring member lookup (none, or `@{me}` only) needs no project and adds no API calls. When member lookup is required and neither `--project` nor a default profile project is set, `wp comment` reads the work package's own project (matching `wp update`), and `wp comment-edit` honors `--project` first, then the profile default, then the activity's work package project (from `_embedded.workPackage` when present, else `GET /api/v3/work_packages/<id>`).

## Considered options

- **Parsing bare `@Name` or `@word`** was rejected: OpenProject display names contain spaces and diacritics, and rewriting bare `@word` would corrupt emails, scoped package names (`@scope/pkg`), decorators, and existing scripts.
- **A repeatable `--mention <user>` flag (alone or alongside `@{...}`)** was rejected: appending mentions cannot place them naturally mid-sentence, search-and-replace forces typing each name twice and fails awkwardly on ids/`me` and `--stdin` bulk items, and supporting two mechanisms creates two ways to do one thing.
- **Supporting `login` lookup** was rejected: stored project memberships do not carry `login` (the memberships API does not guarantee it for non-admins), and no other user flag in the CLI accepts logins.
- **Falling back to `/api/v3/users/<id>` for numeric ids outside project membership** was rejected: a bare id cannot tell a `User` from a `Group` without membership metadata, and OpenProject only notifies principals with access to the project.
