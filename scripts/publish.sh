#!/usr/bin/env bash
# Archives Islet and uploads it to App Store Connect, where it becomes a TestFlight build.
#
#   scripts/publish.sh                # archive and upload
#   scripts/publish.sh --no-upload    # archive and export an .ipa to build/release instead
#   scripts/publish.sh --build 42     # use a specific build number
#
# The build number defaults to the current UTC time (YYYYMMDD.HHMM), so it always increases, and it is
# applied to the app and the widget extension alike (App Store Connect wants them to match).
#
# Signing is automatic, with the Apple ID signed in to Xcode (Settings → Apple Accounts). To use an
# App Store Connect API key instead, set ASC_KEY_PATH (the .p8 file), ASC_KEY_ID and ASC_ISSUER_ID.
set -euo pipefail

cd "$(dirname "$0")/.."

upload=true
build=$(date -u +%Y%m%d.%H%M)
while [[ $# -gt 0 ]]; do
    case $1 in
        --no-upload) upload=false ;;
        --build) build=${2:?--build needs a number}; shift ;;
        -h|--help) sed -n '2,12s/^# \{0,1\}//p' "$0"; exit 0 ;;
        *) echo "Unknown option: $1" >&2; exit 2 ;;
    esac
    shift
done

team=G3V66M4637
out=build/release
archive=$out/Islet-$build.xcarchive

# Release builds take their push-server defaults from the git-ignored Local.xcconfig.
if ! grep -Eq '^ISLET_SERVER_HOST *= *[^ ]' Config/Local.xcconfig 2>/dev/null; then
    echo "Config/Local.xcconfig is missing or has no ISLET_SERVER_HOST; the build would ship without" >&2
    echo "push-server defaults. Copy Config/Local.xcconfig.example and fill it in." >&2
    exit 1
fi

if [[ -n $(git status --porcelain) ]]; then
    echo "warning: the working tree has uncommitted changes, and they will be in this build." >&2
fi

auth=()
if [[ -n ${ASC_KEY_PATH:-} ]]; then
    auth=(-authenticationKeyPath "$ASC_KEY_PATH"
          -authenticationKeyID "${ASC_KEY_ID:?set ASC_KEY_ID}"
          -authenticationKeyIssuerID "${ASC_ISSUER_ID:?set ASC_ISSUER_ID}")
fi

version=$(xcodebuild -project Islet.xcodeproj -target Islet -configuration Release -showBuildSettings 2>/dev/null \
    | awk '$1 == "MARKETING_VERSION" { print $3; exit }')
echo "==> Archiving Islet $version ($build)"
mkdir -p "$out"
rm -rf "$archive"
xcodebuild archive \
    -project Islet.xcodeproj \
    -scheme Islet \
    -configuration Release \
    -destination 'generic/platform=iOS' \
    -archivePath "$archive" \
    -allowProvisioningUpdates \
    ${auth[@]+"${auth[@]}"} \
    -quiet \
    CURRENT_PROJECT_VERSION="$build"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
options=$tmp/ExportOptions.plist
cat > "$options" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>method</key><string>app-store-connect</string>
    <key>destination</key><string>$($upload && echo upload || echo export)</string>
    <key>teamID</key><string>$team</string>
    <key>signingStyle</key><string>automatic</string>
    <key>uploadSymbols</key><true/>
    <key>manageAppVersionAndBuildNumber</key><false/>
</dict>
</plist>
EOF

if $upload; then
    echo "==> Uploading to App Store Connect"
else
    echo "==> Exporting"
fi
xcodebuild -exportArchive \
    -archivePath "$archive" \
    -exportOptionsPlist "$options" \
    -exportPath "$out/export-$build" \
    -allowProvisioningUpdates \
    ${auth[@]+"${auth[@]}"} \
    -quiet

if $upload; then
    echo "==> Uploaded Islet $version ($build). It appears in TestFlight once App Store Connect has processed it."
else
    echo "==> Exported to $out/export-$build"
fi
