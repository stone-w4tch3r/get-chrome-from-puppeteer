These ZIPs contain tiny executable shell fixtures, not browser binaries.
`chrome-linux64.zip` contains `chrome-linux64/chrome` and a `deb.deps` file.
`chrome-linux.zip` contains `chrome-linux/chrome` for Chromium revision tests.
Tests serve them over a local HTTP server and check extraction and cache behavior.
