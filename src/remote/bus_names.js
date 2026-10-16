// Bus messages that cross the link, shared by host.js and client.js.

// emulator -> viewer. Sound blaster data is not here: AudioPump owns it.
export const TO_VIEWER = [
    "emulator-ready", "emulator-loaded", "emulator-started", "emulator-stopped",
    "screen-set-size",
    "serial0-output-byte", "serial1-output-byte", "serial2-output-byte", "serial3-output-byte",
    "virtio-console0-output-bytes",
    "mouse-enable", "vmware-absolute-mouse", "vmware-clipboard-guest",
    "dac-enable", "dac-disable", "dac-tell-sampling-rate",
    "mixer-connect", "mixer-disconnect", "mixer-volume",
    "mixer-gain-left", "mixer-gain-right",
    "mixer-treble-left", "mixer-treble-right", "mixer-bass-left", "mixer-bass-right",
    "pcspeaker-enable", "pcspeaker-disable", "pcspeaker-update",
    "speaker-confirm-initialized",
    "ide-read-start", "ide-read-end", "ide-write-end",
];

// viewer -> emulator. "dac-request-data" is deliberately absent: the pull
// happens here, paced by AudioPump.
export const TO_MACHINE = [
    "keyboard-code", "mouse-click", "mouse-delta", "mouse-wheel", "mouse-absolute",
    "mouse-pointer-lock",
    "serial0-input", "serial1-input", "serial2-input", "serial3-input",
    "virtio-console0-input-bytes", "virtio-console0-resize",
    "vmware-clipboard-host", "speaker-has-initialized",
];
