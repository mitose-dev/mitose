#!/usr/bin/env bash
# Builds the fork addon against the running Node's headers, and the rebirth preload.
set -e
cd "$(dirname "$0")"
mkdir -p build
INC="$(dirname "$(dirname "$(command -v node)")")/include/node"
gcc -O2 -Wall -shared -fPIC -I"$INC" -DNODE_GYP_MODULE_NAME=mitose_fork native/fork.c -o build/mitose_fork.node -ldl
gcc -O2 -Wall -shared -fPIC native/rebirth.c -o build/rebirth.so -ldl -lpthread
echo "built build/mitose_fork.node and build/rebirth.so against $INC"
