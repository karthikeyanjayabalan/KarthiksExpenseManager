# Karthik's Expense Manager

An installable expense tracker for phone and desktop. It works offline and syncs through a private GitHub repository.

- **This repository** holds only the app code, to be served by GitHub Pages.
- **A separate private repository** (for example `expense-data`) holds `expenses.json`.

## Run and test

    npm start      # http://localhost:8321
    npm test

There is nothing to install or build. `npm start` uses Python.

## Connect a device

1. Create a private repository for the data.
2. In GitHub, go to Settings > Developer settings > Personal access tokens > Fine-grained tokens. Create a token limited to that repository, with **Contents: Read and write**.
3. In the app, open Settings > GitHub sync and enter the repository and token. Repeat on each device.

The token is stored in that browser. Other GitHub Pages sites under the same account share the same browser storage, so only host pages you trust there. If a device is lost, revoke its token on GitHub.

If the same expense is edited on two devices, the newest edit wins.

## Install

- Android or desktop Chrome/Edge: use Install app in the browser menu.
- iPhone: in Safari, use Share > Add to Home Screen.
