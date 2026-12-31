# Wallet verification windows

Run the read-only check from the wallet checkout with Node 24 and Python 3.

```
python tools/release-windows.py path/to/paperclip-dex-wallet-chromium.zip > limits.json
node tools/check-windows.mjs limits.json
```

Use trusted copies of both public packages and verify both digests first. Repeat the check for Firefox. The scheduled workflow checks that both ZIPs have the same version and limits, and compares them with the default branch. The script parses the archives as data without running downloaded code. The workflow is inactive until published. The optional repository secret `WINDOW_NTFY_URL` is the full HTTPS topic URL. Only the workflow failure step receives it, including when the download or comparison fails. Keep it out of the extension and all logs.

A nonzero exit calls for review. Verify agreement on a fresh tip and the first blocked route. Investigate endpoint failures before changing any pins. Two valid sources can briefly disagree when a block arrives. Use a second reading to distinguish that case from an outage. The first warning is 21 estimated days before a new anchor would be refused. This includes store review time. It is a scheduling threshold and never changes a user's approved swap. Confirm the installed browser builds independently if store releases lag the public ZIP.

For Litecoin, verify the new retarget against the old checkpoint using linked scrypt-checked headers. Check the block hashes with an independent provider. Retain historical pins, verify old exits and test one below, at and one above each new-start boundary. Keep proof validation active throughout. The status check cannot determine whether a user has been paid.

Run the complete test suite and the two package upgrade rehearsals before distribution. When the browser package changes, update the predecessor checkout in the workflow to the last verified release commit. The Chromium rehearsal restarts a disposable profile. Firefox replaces a temporary extension in place. Neither test proves signed store delivery.
