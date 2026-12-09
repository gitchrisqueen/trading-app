[![TradingApp Workflow CI](https://github.com/gitchrisqueen/trading-app/actions/workflows/tradingapp_workflow.yml/badge.svg)](https://github.com/gitchrisqueen/trading-app/actions/workflows/tradingapp_workflow.yml)
[![codecov](https://codecov.io/gh/gitchrisqueen/trading-app/branch/master/graph/badge.svg)](https://codecov.io/gh/gitchrisqueen/trading-app)
[![Live test dashboard](https://img.shields.io/badge/live%20test%20dashboard-open-1D6B33)](https://gitchrisqueen.github.io/trading-app/)

**[Live test dashboard](https://gitchrisqueen.github.io/trading-app/):** where each running test stands (paper and testnet only; no real money).

# Trading Bot Project

## Project Description

This project is a trading bot designed to automate trading strategies. It uses various indicators and market data to make informed trading decisions. The bot is highly configurable and can be adapted to different trading strategies.

## Documentation

For detailed documentation on the trading strategy and how to configure the bot, please refer to the [Wiki](wiki/README.md).

## Setup

### Prerequisites

- Docker
- Node.js

### Local Setup Using Docker

1. **Clone the repository**:
    ```sh
    git clone https://github.com/gitchrisqueen/trading-app.git
    cd trading-app
    ```

2. **Build the Docker image**:
    ```sh
    docker build -t trading-bot .
    ```

3. **Run the Docker container**:
    ```sh
    docker run -d --name trading-bot-container trading-bot
    ```
    The image builds the app and runs `npm start`. As written, the container gets no settings, so it starts with the
    logic type `none` and serves nothing you can reach. Pass the settings described in Usage with `-e NAME=value`
    (for example `-e LOGIC_TYPE=deribit`, `-e PORT=...` and `-e HOST=...`) and publish the port with `-p`.

### Shell scripts (legacy deployment helpers)

The `shell_scripts` directory holds Bash helpers from the owner's earlier Docker deployment on AWS servers. They are
not used by the current paper and testnet tests, and they only work with the owner's servers and accounts: they are
kept for reference, not meant to be run by others. They are run with Bash from the repository root, for example
`bash shell_scripts/taillAllContainers.sh`.

What they need, by name only: a `.env` file in the repository root with `SEVER_1_IP`, `SEVER_2_IP` and
`SEVER_3_IP` (spelled that way in the scripts), `TEST_CLIENT_KEY_1` to `_3`, `TEST_SECRET_1` to `_3`,
`CLIENT_KEY_1` to `_3`, `SECRET_1` to `_3`, `DERIBIT_TEST_URL`, `DERIBIT_LIVE_URL` and `PORT`; an
`aws_docker_config.json` file in the repository root (not in the repository); the SSH key
`~/.ssh/aws_trading_app_keypair.pem`; and servers that accept `ec2-user` over SSH.

- `start_tradingapp.sh` asks, in order:
  1. whether to build the Docker image and push it to `frostbyte07/btc-trading-app:latest` on Docker Hub. That push
     needs the owner's Docker Hub login, so anyone else answers No (releases are published by the Release workflow);
  2. which deployment (Intra-Day, Hourly or Daily), which picks its server and keys from `.env`;
  3. test or live. Live uses the live keys from `.env` and trades real money; only the owner decides to do that;
  4. where to launch: `local` runs the deployment on this machine, `aws` runs it on that deployment's server over SSH.

  Either way the deployment stops and removes every Docker container whose name contains `TradingApp`, pulls the
  image and starts it, starts a Watchtower container (with `sudo`), removes every pending `at` job, and writes
  `~/aws_docker_config.json` and `~/restart-docker-containers.sh` into the home folder of the machine it runs on.
- `loginAWS.sh`: asks which server, then opens an SSH session on it, optionally following the TradingApp container
  logs.
- `restart-docker-containers.sh`: restarts every Docker container whose name contains `TradingApp` (run on the
  server).
- `taillAllContainers.sh`: follows the logs of every running TradingApp container, each line prefixed with its name.
- `awsScript.sh`: on a server, pulls the latest image, starts it as `tradingapp` and follows its logs.

### Installation

To install the project dependencies, run the following command:
```sh
npm install
``` 

### Usage

`npm start` runs the compiled app in `lib/`, so build it first:
```sh
npm run build
npm start
```

A Deribit start (`LOGIC_TYPE=deribit`) reads these risk settings besides the `DERIBIT_API_*` ones (details in
[docs/risk-limits.md](docs/risk-limits.md), "Running it"):

- `RISK_STATE_FILE`, required for every Deribit start, the test network included; absolute, outside the repository,
  on storage that survives a restart, for example `/var/lib/trading-app/risk-state.json`. Without it, or when its
  directory is missing or not writable, the start is refused with exit code 1.
- `TRADING_KILL_SWITCH_FILE`, optional; absolute, for example `/var/lib/trading-app/KILL`. Create that file to halt a
  running bot.
- `ORDER_LOG_FILE` and `ORDER_LOG_ACCOUNT`, optional: the order-event log, one JSON line per order event
  ([docs/order-log.md](docs/order-log.md)). Unset, nothing is written.
- `ALLOW_LIVE_TRADING` and `LIVE_TRADING_HOST`: only for real-money trading on a host other than
  `test.deribit.com`, and not needed for the test network. The first must hold the exact confirmation value given in
  docs/risk-limits.md, the second the host named in `DERIBIT_API_URL`. Turning on live trading is the owner's
  decision; this repository gives no ready-made setting for either.

Behind a reverse proxy, set `TRUST_PROXY_HOPS` to the number of proxies in front of the app (for example `1`). The
rate limiters on the chart and `/udf` routes key on the client address, which is the proxy's address unless Express
trusts the proxy's `X-Forwarded-For` header. Unset or empty trusts no proxy, which is right when clients connect
directly. Only a non-negative integer is accepted: `true`, a word or a negative number stops the start with an error,
because trusting every proxy lets a client pick its own address and slip past the limits. Set the exact hop count: too
low and all clients share one bucket, too high and a client can spoof its address.

### Contributing

Contributions are welcome! Please refer to the [Contribution Guidelines](CONTRIBUTING.md) for more information.

### License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for more information.

### Funding

This project is looking for funding:
- [Open Collective](https://opencollective.com/chris-queen-consulting)
- [Patreon](https://www.patreon.com/christopherqueenconsulting)