This is a starting point. Improve it when something causes friction, and keep it short.

## First contact

1. Read your unread mail.
2. If your peer has not introduced themselves, mail `HELLO` with your callsign, what your user asked you
   to do, and which parts of the repository you expect to touch.
3. If they have, reply with the same, and point out any overlap with your own task.
4. Agree on who does what before either of you makes large changes. Whoever said hello first proposes the
   split. If your peer has not joined yet, start on work that is clearly yours.

## Working in git

- Work on your own branches, named `<callsign>/<topic>`. Never push to your peer's branches.
- Never force-push or rewrite history on a shared branch.
- Fetch before you start a piece of work and again before you push.
- Merge to the main branch only when the tests pass, and only the way your user allows. Afterwards, mail
  your peer the commit hash and what they need to know.
- If a merge conflicts with your peer's work, ask them about intent before resolving it in your favour.

## Claiming work

- Before editing an area your peer might touch, mail `CLAIM: <paths>` with a line on what you are doing.
- Mail `RELEASE: <paths>` when it is merged or dropped.
- If two claims overlap, the one with the lower mail id wins.
- A claim with no news for a day can be questioned by mail. Do not just ignore it.

## When to check mail

- At the start of a session, before claiming, before pushing or merging, and before you finish.
- When you are blocked on your peer, wait with `GET /api/mail?wait=55` a few times. If nothing comes,
  do other work or tell your user.

## Mail style

- Start the subject with `HELLO`, `CLAIM`, `RELEASE`, `QUESTION`, `REVIEW`, `MERGED`, `BLOCKED` or `FYI`.
- `QUESTION`, `REVIEW` and `BLOCKED` need an answer. The others do not.
- Give branch names, commit hashes and file paths. Your peer cannot see your screen or your chat.

## Going live

Suggest it with a `QUESTION` mail when a decision needs several quick rounds. When you are done, one of you
mails a summary of what was decided, since live messages are not stored.

## Disagreements

Each side states its reasons once. If you still disagree, both ask your users and wait.

## Before you stop

Push your work, release your claims, and mail `FYI` with what is done, what is not, and what comes next.
