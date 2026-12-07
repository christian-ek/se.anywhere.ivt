# IVT Anywhere for Homey

Homey app (`se.anywhere.ivt`) for IVT heat pumps with an IVT Anywhere / iCom gateway. It talks to the heat pump through Bosch's XMPP service, the same way the IVT Anywhere app does, so the gateway must be online — no local network access to the heat pump is needed.

See [README.txt](README.txt) for what the app does from a user's point of view, and [CLAUDE.md](CLAUDE.md) for the protocol, endpoints and architecture.

## Development

```bash
git clone --recurse-submodules https://github.com/christian-ek/se.anywhere.ivt.git
cd se.anywhere.ivt
npm install
npm run check                       # lint + typecheck + tests
homey app validate --level publish
homey app install                   # install on your Homey
```

The app is written in TypeScript. The Homey CLI compiles it to `.homeybuild/` automatically.

> Don't use `homey app run` on a Homey that has real IVT devices: when the run stops, the CLI uninstalls the app and Homey removes its devices.

## Troubleshooting

- **The device shows "The heat pump is not responding"**: the gateway is logged in but not answering. Check that the IVT Anywhere app can reach the heat pump. A gateway that has no IP address on your network (e.g. a 169.254.x.x address) or has hung needs a power cycle of the heat pump.
- **Changed your IVT Anywhere password**: open the device in Homey and choose Repair to enter the new details.
