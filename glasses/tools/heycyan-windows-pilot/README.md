# K9 HeyCyan Windows photo pilot
This is an isolated pilot, not a replacement for K9, a webcam driver, or a production camera feature. It uses the documented CyanBridge album layout with an independent Node HTTP client. No mobile binaries or firmware are bundled.

Windows connected to the target V03 Pro over BLE. Neither the CyanBridge-compatible application control channel nor the Windows Wi-Fi Direct session for this exact firmware has been proved. Do not send a command to an unidentified GATT service or guess the device address.

Once the glasses are in transfer mode and Windows has verified the glasses and local interface addresses on the paired Wi-Fi link, the probe tests copying a single new JPEG made with the physical shutter. A device that cannot take a picture while serving its album will need a separate pre-capture baseline and a transfer-mode state machine; this probe does not automate that transition.

From a supervised terminal run:

    node heycyan-photo-probe.mjs <verified-glasses-IP> <Windows-link-IP> <new-test-page.jpg>
    node --test heycyan-photo-probe.test.mjs

Use a fabricated test page only. The probe fetches an initial album index, requires explicit confirmation after one test capture, and copies only one newly listed JPEG to a path that does not already exist. No redirects, public destinations, cloud upload, or school-data writes. The JPEG dimensions check rejects thumbnails but does not establish readability; inspect the output on Windows.

Hardware acceptance: verify the correct connected glasses, prove transfer mode and Wi-Fi pairing without a relay, receive the one new original photo, inspect that the whole test page is readable, then connect the verified transport to Teacher Lens. The included local HTTP tests do not prove hardware compatibility.

Reference: https://github.com/FerSaiyan/Alternative-HeyCyan-App-and-SDK/blob/main/android/AGENTS.md
