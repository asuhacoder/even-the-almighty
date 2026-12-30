export interface ServiceSpec {
  readonly nodePath: string;
  readonly cliPath: string;
  readonly home: string;
  readonly label?: string;
  readonly pathEnv?: string;
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function launchdPlist(spec: ServiceSpec): string {
  const label = spec.label ?? 'com.example.almighty';
  const pathEntry = spec.pathEnv ? `\n    <key>PATH</key>\n    <string>${xml(spec.pathEnv)}</string>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(spec.nodePath)}</string>
    <string>${xml(spec.cliPath)}</string>
    <string>start</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ALMIGHTY_HOME</key>
    <string>${xml(spec.home)}</string>${pathEntry}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xml(spec.home)}/state/logs/host.log</string>
  <key>StandardErrorPath</key>
  <string>${xml(spec.home)}/state/logs/host.err.log</string>
</dict>
</plist>
`;
}

export function systemdUnit(spec: ServiceSpec): string {
  const quote = (s: string) => (/[\s"\\]/.test(s) ? `"${s.replace(/(["\\])/g, '\\$1')}"` : s);
  return `[Unit]
Description=Almighty host for Even Realities G2
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Environment=ALMIGHTY_HOME=${quote(spec.home)}
ExecStart=${quote(spec.nodePath)} ${quote(spec.cliPath)} start
Restart=on-failure
RestartSec=5
NoNewPrivileges=true

[Install]
WantedBy=default.target
`;
}
