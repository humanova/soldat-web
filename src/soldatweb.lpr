{*******************************************************}
{                                                       }
{       SOLDAT (WebAssembly build)                      }
{                                                       }
{       Copyright (c) 2001 Michal Marcinkowski          }
{                                                       }
{*******************************************************}

library soldatweb;

uses
  WebWideString,  // WideString/UnicodeString conversions (no libc iconv in wasm)
  WebCodePage,
  CHeap,
  CLibs,
  SysUtils,
  Client in 'client/Client.pas',
  WebMain;

{$I WebExports.inc}

begin
  DefaultSystemCodePage := CP_UTF8;
end.
