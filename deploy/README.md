# Bitdrum on a server of your own

Bitdrum's hosted mode (`serve --http`) in a container, next to a proxy on the same server that serves your domain over
HTTPS. The proxy reaches it as `bitdrum:8787` on a network that nothing else is on, and Bitdrum reaches the internet by
a network of its own.

## The image

Build it on any machine, for the server's processor, and bring it along:

```sh
docker build --platform linux/amd64 -t bitdrum .
docker save bitdrum | gzip | ssh <server> 'gunzip | docker load'
```

## Running it

```sh
docker network create --internal --subnet 10.89.0.0/24 neighbours     # once: the proxy's address on it is 10.89.0.2
cp deploy/bitdrum.env.example deploy/bitdrum.env && chmod 600 deploy/bitdrum.env   # then fill it in
docker compose -f deploy/docker-compose.yml up -d
```

What is in `deploy/.env` sets up the container: `IMAGE`, `DATA_VOLUME` (the data, `bitdrum-data` unless said
otherwise), `PROXY_NETWORK` and `MEMORY` (512 MB unless said otherwise). Bitdrum itself refuses `BITDRUM_*` names that
it does not know, so they are not in `bitdrum.env`.

## The proxy

It sets `CF-Connecting-IP` to the client's address, and `BITDRUM_TRUSTED_PROXY_IPS` is its own address on the network,
so that Bitdrum believes nobody else about who is asking. With Caddy:

```
your.domain {
	header Strict-Transport-Security "max-age=31536000"
	header -Server
	reverse_proxy bitdrum:8787 {
		header_up CF-Connecting-IP {remote_host}
	}
}
```

## Backups

[`backup.sh`](backup.sh), as `/usr/local/sbin/bitdrum-backup`, every night from cron: the data folder, copied while
Bitdrum is paused for a moment, kept for two weeks in `/var/backups/bitdrum`. To restore one, stop Bitdrum, empty the
volume, and unpack the copy into it as the user `node` (1000).

## Moving here from another host

Only one Bitdrum may run with the same data, or a wallet would be open in two places at once:

1. Stop it there.
2. Copy its data folder (`BITDRUM_HOME`, `/var/data` on Render) into the volume, owned by 1000:1000.
3. Start it here, with the same settings and keys as there.
4. Point the domain at this server, and let the proxy get its certificate.

The domain stays the same, so the passkeys that belong to it go on working.
