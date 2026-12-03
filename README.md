[![TradingApp Workflow CI](https://github.com/gitchrisqueen/btc-trading-app/workflows/TradingApp%20Workflow%20CI/badge.svg)](https://github.com/gitchrisqueen/btc-trading-app/actions?query=workflow%3A%22TradingApp+Workflow+CI%22)
 [![codecov](https://codecov.io/gh/gitchrisqueen/btc-trading-app/branch/master/graph/badge.svg?token=LWZJEUV38A)](https://codecov.io/gh/gitchrisqueen/btc-trading-app)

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
    git clone https://github.com/yourusername/trading-bot.git
    cd trading-bot
    ```

2. **Build the Docker image**:
    ```sh
    docker build -t trading-bot .
    ```

3. **Run the Docker container**:
    ```sh
    docker run -d --name trading-bot-container trading-bot
    ```

### Running Shell Scripts

The project includes several shell scripts located in the `shell_scripts` directory. These scripts are used for various tasks such as data fetching, backtesting, and more.

To run a script, use the following command:
```sh
node shell_scripts/<script_name>.js
```

### Installation

To install the project dependencies, run the following command:
```sh
npm install
``` 

### Usage

To start the trading bot, run:
```sh
npm start
```

A Deribit start (`LOGIC_TYPE=deribit`) reads these risk settings besides the `DERIBIT_API_*` ones (details in
[docs/risk-limits.md](docs/risk-limits.md), "Running it"):

- `RISK_STATE_FILE`, required for every Deribit start, the test network included; absolute, outside the repository,
  on storage that survives a restart, for example `/var/lib/trading-app/risk-state.json`. Without it, or when its
  directory is missing or not writable, the start is refused with exit code 1.
- `TRADING_KILL_SWITCH_FILE`, optional; absolute, for example `/var/lib/trading-app/KILL`. Create that file to halt a
  running bot.
- `ALLOW_LIVE_TRADING` and `LIVE_TRADING_HOST`: only for real-money trading on a host other than
  `test.deribit.com`, and not needed for the test network. The first must hold the exact confirmation value given in
  docs/risk-limits.md, the second the host named in `DERIBIT_API_URL`. Turning on live trading is the owner's
  decision; this repository gives no ready-made setting for either.

### Contributing

Contributions are welcome! Please refer to the [Contribution Guidelines](CONTRIBUTING.md) for more information.

### License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for more information.

### Funding

This project is looking for funding:
- [Open Collective](https://opencollective.com/chris-queen-consulting)
- [Patreon](https://www.patreon.com/christopherqueenconsulting)