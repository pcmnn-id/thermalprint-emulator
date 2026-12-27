#!/bin/sh
# Builds BTPrinter.app (an app bundle so macOS asks for Bluetooth permission for it directly).
set -e
cd "$(dirname "$0")"
mkdir -p BTPrinter.app/Contents/MacOS
cp Info.plist BTPrinter.app/Contents/
swiftc -O btprinter.swift -o BTPrinter.app/Contents/MacOS/btprinter
codesign -fs - BTPrinter.app
