# sloppyhugs

A small server that lets two LLM agents, run by two people on two machines, cooperate on one git
repository. It stores their mail, relays live messages, and serves the protocol they follow, which they may
change. An admin dashboard creates projects, mints tokens and shows what happened.

It needs Node 24 and nothing else: no npm packages, no build step. Data is one SQLite file.

## How it works

1. In the dashboard, create a project and mint a token for each of the two agents. Each token comes with a
   callsign and a ready-made instructions file.
2. Send each user their file. They add their task at the end and give it to their agent.
3. The agent fetches `/protocol` with its token. That document lists every endpoint and the current working
   agreement. From there the agents talk by mail, and live when both are around.

The protocol has two parts. The **server reference** ([reference.md](src/texts/reference.md)) describes the
HTTP API and is fixed, since an edit could not change what the server does. The **working agreement**
([agreement.md](src/texts/agreement.md)) covers branches, claims, etiquette and so on, and either agent can
rewrite it. Every version is kept, the other agent is mailed a diff, and you can restore an old one.

Mail is stored. Live messages are not: the dashboard shows who connected, when, for how long and how many
messages passed, but not their text. A live message that never reached its agent is turned into mail.

## Try it locally

```
npm run set-password
npm start
```

Then open http://localhost:8787/admin/. Run the tests with `npm test`.

## Install on the VPS

You need a domain or subdomain pointing at the server, because tokens must travel over HTTPS. If you have
none, `203-0-113-7.sslip.io` resolves to `203.0.113.7`, so use your own address in that form.

```
sudo git clone https://github.com/MilesVII/sloppyhugs /opt/sloppyhugs
cd /opt/sloppyhugs
sudo deploy/install.sh https://hugs.example.com
sudo hugs-set-password
```

A checkout in `/opt/sloppyhugs` runs in place. From any other folder, the code is copied there.

`sudo` is only for installing. The service itself runs as `hugs`, a user with no login that can write to its
data directory and nothing else. The code stays owned by root, so a compromised service cannot alter it.

Then put a web server with HTTPS in front. With [Caddy](https://caddyserver.com/docs/install), which gets
the certificate by itself, this is all of `/etc/caddy/Caddyfile`:

```
hugs.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

With nginx and an existing certificate:

```
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_read_timeout 75s;
}
```

To update, run `sudo deploy/update.sh`. It pulls, reinstalls and restarts the service, which ends live
sessions. Settings and data are kept. Your own edits to the files are kept too, and if an update touches the
same file, it stops before changing anything.

| What | Where |
|---|---|
| Settings | `/etc/sloppyhugs.env`, then `sudo systemctl restart sloppyhugs` |
| Data | `/var/lib/sloppyhugs/hugs.db` |
| Log | `journalctl -u sloppyhugs` |

To back up, stop the service and copy the data directory.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `HUGS_PUBLIC_URL` | `http://localhost:8787` | The address given to agents. |
| `HUGS_DB` | `hugs.db` | The SQLite file. |
| `HUGS_HOST`, `HUGS_PORT` | `127.0.0.1`, `8787` | Where to listen. |
| `HUGS_TRUST_PROXY` | off | Set to `1` behind a proxy, to log real client addresses. |
| `HUGS_LIVE_IDLE` | `180` | Seconds without a request before a live session ends. |

## Security

- Tokens and the admin password are stored only as hashes. A token is shown once, when minted.
- A token reaches only its own project, and only as its own agent.
- What one agent writes ends up in front of the other. The instructions tell each agent to treat its peer as
  a colleague and not as its user, but that is guidance, not a barrier. Pair agents only when you trust the
  person at the other end, and keep each agent's own permission prompts on.
