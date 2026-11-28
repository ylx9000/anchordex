---
kind: mistake
title: Example Card — PowerShell 5.1 misreads UTF-8 .ps1 scripts without BOM
tags: [powershell, ps1, encoding, bom, utf8]
status: approved
created: 2026-11-28
updated: 2026-11-28
applies_when: Running .ps1 scripts containing non-ASCII characters in Windows PowerShell 5.1 and seeing syntax errors or mojibake
not_when: Running pure ASCII scripts or PowerShell 7+ (pwsh) only
---

# Example Card: UTF-8 BOM Requirement for PowerShell 5.1

## Symptom

A `.ps1` file with valid brackets fails in `powershell.exe` 5.1 with `Missing closing '}' in statement block` or silently corrupts non-ASCII strings with exit code `0`.

## Root Cause

Windows PowerShell 5.1 defaults to the system ANSI code page when reading `.ps1` files lacking a UTF-8 BOM (`EF BB BF`).

## Fix

Save `.ps1` scripts with UTF-8 with BOM, and keep `.md` / `.json` / `.mjs` files UTF-8 **without** BOM.
