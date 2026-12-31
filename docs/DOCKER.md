# Running the engine in Docker

This guide is for an engine that runs in a container, for example inside an MCP gateway, on a Linux host. You approve its
commands from your own machine, with the desktop application or a browser.

Two containers share one folder:

| Container | What it does | Network |
|---|---|---|
| Your gateway | Runs the engine, `mcp-ssh-manager` | Its own, unchanged |
| `ssh-manager-control` | Shows the requests and takes your decisions | The host's |

They talk through a socket in that folder, not over the network. The control plane listens on `127.0.0.1` of the host only,
and you reach it over SSH. You publish no port and need no relay.

You need version 4.6.0 or later on both sides, and an SSH access to the host that allows port forwarding.

## 1. Start the control plane

Copy [`compose.yaml`](../examples/docker/compose.yaml) to a new folder on the host. From there, create the folder the two
containers will share, and start:

```bash
sudo install -d -m 700 /srv/ssh-manager
echo "SSH_MANAGER_DATA=/srv/ssh-manager" > .env
docker compose up -d
```

## 2. Give the engine the same folder

In the gateway's container, mount the folder at the same place:

```yaml
    volumes:
      - /srv/ssh-manager:/root/.ssh-manager
```

Then declare the engine in the gateway's own configuration. Most of them use this form:

```json
{
  "mcpServers": {
    "ssh-manager": {
      "command": "npx",
      "args": ["-y", "mcp-ssh-manager@4"],
      "env": { "SSH_MANAGER_KNOWN_HOSTS": "/root/.ssh-manager/known_hosts" }
    }
  }
}
```

- **Both containers must run as the same user.** The files and the socket are readable by their owner only. The files here
  are for root; see [below](#if-the-gateway-does-not-run-as-root) for another user.
- **Do not start another control plane in the gateway.** The last one started takes the requests.

## 3. Open the interface

Read the link the control plane printed:

```bash
docker compose logs ssh-manager-control
```

**With the desktop application**, add the host under *Servers*, then open *Options → Remote engine*. Choose the host, paste
the link, and tick *Pair this application with the engine*. It then finds the engine again by itself after a restart.
[More about following an engine](../README.md#follow-an-engine-on-another-machine).

**With a browser**, open a tunnel, then the link:

```bash
ssh -L 8722:127.0.0.1:8722 you@your-host
```

## 4. Add your servers

Add them in that interface, and choose there which ones need your approval. For a server that uses an SSH key, put the key in
the shared folder, so that both containers find it at the same path:

```bash
sudo mkdir -p /srv/ssh-manager/keys
sudo install -m 600 ~/.ssh/id_ed25519 /srv/ssh-manager/keys/
```

The path to give is the one inside the containers: `/root/.ssh-manager/keys/id_ed25519`.

## If the gateway does not run as root

Give the folder to the gateway's user, here number 1000:

```bash
sudo chown -R 1000:1000 /srv/ssh-manager
```

In `compose.yaml`, add that user and use the paths of its home. In the gateway, use the same two paths.

```yaml
    user: "1000:1000"
    environment:
      HOME: /home/node
      SSH_MANAGER_KNOWN_HOSTS: /home/node/.ssh-manager/known_hosts
      NPM_CONFIG_PREFER_OFFLINE: "true"
    volumes:
      - ${SSH_MANAGER_DATA:-./ssh-manager}:/home/node/.ssh-manager
```

## Good to know

- **The folder holds everything**: servers, passwords, and the key that decrypts them, since a container has no keychain.
  Whoever can read it can use your servers. Back it up as you would a password.
- **If the agent can reach the Docker host itself**, set that server's approval to *Every request*. A command run there as root, or
  by a member of the `docker` group, can read the link in the logs, and so approve its own requests. *Everything but reads* is not
  enough there: `docker logs` is a read.
- **When the control plane is stopped**, commands that need an approval are refused. The others run as usual.
- **Gateways have a time limit of their own**, often 60 seconds, while an approval waits up to 120. Raise the gateway's limit
  above 120 seconds plus the time your commands take (in MCPHub, `options.timeout` of the server, in milliseconds), or give
  the engine a shorter one with `SSH_MANAGER_APPROVAL_TIMEOUT_MS`, for example `50000`, in the gateway's `env` for it. A
  request the gateway cancels leaves the screen, and approving it late runs nothing.
- **To update**, run `docker compose up -d --force-recreate`, and recreate the gateway's container too, so that both run the
  same version. The pairing, the servers and their keys stay in the folder. A simple restart keeps the version installed.
- **On Unraid**, give the folder by the path of its disk or pool, such as `/mnt/cache/appdata/ssh-manager`. This setup works
  with MCPHub on its bridge network ([#229](https://github.com/bvisible/mcp-ssh-manager/issues/229)), with the same folder mounted
  on `/root/.ssh-manager` in both containers. `/mnt/user` has not
  been tried.
- **Docker Desktop on macOS or Windows** runs containers in a virtual machine, and "the host's network" is that machine's.
  There, run the engine without Docker instead.
