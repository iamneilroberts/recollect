; Recollect Scan: installer for the Windows scan station (Inno Setup 6).
; Build: dotnet build ..\src\RecollectScan.csproj -c Release -o ..\out   then   iscc /DAppVersion=1.0.0 RecollectScan.iss
; Installs for the current Windows user only (no administrator needed) into %LOCALAPPDATA%\Programs\Recollect Scan.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#define BuildDir "..\out"

[Setup]
AppId={{8E5B6C2A-4F1D-4C8B-9A57-3D2E1F0A9B61}
AppName=Recollect Scan
AppVersion={#AppVersion}
AppPublisher=Recollect
AppPublisherURL=https://recollect.family
DefaultDirName={autopf}\Recollect Scan
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=Output
OutputBaseFilename=RecollectScanSetup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName=Recollect Scan
UninstallDisplayIcon={app}\RecollectScan.exe
CloseApplications=no
MinVersion=10.0

[Files]
Source: "{#BuildDir}\RecollectScan.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#BuildDir}\RecollectScan.exe.config"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\Recollect Scan"; Filename: "{app}\RecollectScan.exe"

[Registry]
; start at sign-in
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "Recollect Scan"; ValueData: """{app}\RecollectScan.exe"""; Flags: uninsdeletevalue
; this installer's own answers, offered again when updating (the app keeps its settings in %APPDATA%\Recollect Scan)
Root: HKCU; Subkey: "Software\Recollect Scan"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Recollect Scan"; ValueType: string; ValueName: "Folder"; ValueData: "{code:GetFolder}"
Root: HKCU; Subkey: "Software\Recollect Scan"; ValueType: string; ValueName: "UseFolder"; ValueData: "{code:UseFolderFlag}"
Root: HKCU; Subkey: "Software\Recollect Scan"; ValueType: string; ValueName: "Live"; ValueData: "{code:LiveFlag}"

[Run]
; the key goes to the app in a file in Setup's private temp folder (never on a command line); the app encrypts it
; with Windows DPAPI for this user and deletes the file
Filename: "{app}\RecollectScan.exe"; Parameters: "--configure --folder ""{code:GetFolder}"" --key-file ""{code:GetKeyFile}"" --use-folder {code:UseFolderFlag} --live {code:LiveFlag}"; StatusMsg: "Saving your settings..."; Flags: runhidden waituntilterminated
Filename: "{app}\RecollectScan.exe"; Description: "Start Recollect Scan now"; Flags: nowait postinstall

[UninstallRun]
Filename: "{sys}\taskkill.exe"; Parameters: "/f /im RecollectScan.exe"; Flags: runhidden; RunOnceId: "StopRecollectScan"

[UninstallDelete]
; settings, the encrypted key, the list of sent photos, and the log. The scan folder and its photos are left alone.
Type: filesandordirs; Name: "{userappdata}\Recollect Scan"
Type: filesandordirs; Name: "{localappdata}\Recollect Scan"

[Code]
const
  PlustekPage = 'https://plustek.com/us/products/film-photo-scanners/ephoto-z300/support.php';
  Site = 'https://recollect.family';
  UninstallPath = 'Software\Microsoft\Windows\CurrentVersion\Uninstall';

var
  PlustekStep: TWizardPage;
  PlustekBox: TNewCheckBox;
  PlustekFound: TNewStaticText;
  HowPage: TInputOptionWizardPage;
  FolderPage: TInputDirWizardPage;
  KeyPage: TInputQueryWizardPage;
  HaveOldKey: Boolean;

// ---- Plustek ePhoto: is it installed? Any Uninstall entry naming ePhoto or Plustek, 32- and 64-bit, machine and user. ----

function UninstallEntryFound(Root: Integer): Boolean;
var
  Names: TArrayOfString;
  I: Integer;
  Name: String;
begin
  Result := False;
  if not RegGetSubkeyNames(Root, UninstallPath, Names) then Exit;
  for I := 0 to GetArrayLength(Names) - 1 do
    if RegQueryStringValue(Root, UninstallPath + '\' + Names[I], 'DisplayName', Name) then
      if (Pos('EPHOTO', Uppercase(Name)) > 0) or (Pos('PLUSTEK', Uppercase(Name)) > 0) then
      begin
        Result := True;
        Exit;
      end;
end;

function PlustekInstalled: Boolean;
begin
  Result := UninstallEntryFound(HKLM32) or UninstallEntryFound(HKCU32);
  if not Result and IsWin64 then
    Result := UninstallEntryFound(HKLM64) or UninstallEntryFound(HKCU64);
end;

procedure PlustekLinkClick(Sender: TObject);
var
  ErrorCode: Integer;
begin
  ShellExecAsOriginalUser('open', PlustekPage, '', '', SW_SHOWNORMAL, ewNoWait, ErrorCode);
end;

// ---- the station key: checked live against recollect.family ----

function KeyLooksRight(Key: String): Boolean;
begin
  Result := (Length(Key) >= 13) and (Length(Key) <= 103) and (Pos(' ', Key) = 0)
    and ((Copy(Key, 1, 3) = 'rs_') or (Copy(Key, 1, 3) = 'rk_'));
end;

// the batch title from the JSON reply; empty when it is null
function JsonTitle(Body: String): String;
var
  I: Integer;
  C: String;
begin
  Result := '';
  I := Pos('"batch_title":"', Body);
  if I = 0 then Exit;
  I := I + Length('"batch_title":"');
  while I <= Length(Body) do
  begin
    C := Copy(Body, I, 1);
    if C = '"' then Exit;
    if C = '\' then
    begin
      I := I + 1;
      C := Copy(Body, I, 1);
    end;
    Result := Result + C;
    I := I + 1;
  end;
end;

function CheckKey(Key: String; var Msg: String): Boolean;
var
  Http: Variant;
  Code: Integer;
  Body, Title: String;
begin
  Result := False;
  try
    Http := CreateOleObject('WinHttp.WinHttpRequest.5.1');
    Http.Open('GET', Site + '/u/check', False);
    Http.SetRequestHeader('Authorization', 'Bearer ' + Key);
    Http.Send('');
    Code := Http.Status;
    Body := Http.ResponseText;
  except
    Msg := 'Could not reach recollect.family. Check that this computer is online, then press Next again.' + #13#10#13#10 + GetExceptionMessage;
    Exit;
  end;
  if Code = 401 then
    Msg := 'Recollect does not accept this key. Copy it again, or make a new one on recollect.family (Settings, Scan station).'
  else if (Code <> 200) or (Pos('"batch_title"', Body) = 0) then
    // a Cloudflare sign-in page (redirect followed) also lands here
    Msg := 'Recollect is not ready for scan stations yet (answer ' + IntToStr(Code) + '). Ask whoever runs your family''s Recollect.'
  else
  begin
    Result := True;
    Title := JsonTitle(Body);
    if Title = '' then
      Msg := 'The key works.' + #13#10#13#10 + 'Before you scan, pick a batch to scan into on recollect.family: open a batch and turn on "Scan into this batch".'
    else
      Msg := 'The key works. Scans will go into "' + Title + '".';
  end;
end;

// ---- pages ----

procedure CreatePlustekStep;
var
  Intro, Link: TNewStaticText;
begin
  PlustekStep := CreateCustomPage(wpWelcome, 'Step 1: install the Plustek ePhoto software',
    'Windows needs Plustek''s driver to use the ePhoto Z300 scanner.');

  Intro := TNewStaticText.Create(PlustekStep);
  Intro.Parent := PlustekStep.Surface;
  Intro.AutoSize := False;
  Intro.WordWrap := True;
  Intro.Width := PlustekStep.SurfaceWidth;
  Intro.Height := ScaleY(120);
  Intro.Caption :=
    '1. Click the link below. On Plustek''s page, download the Windows installer for the ePhoto Z300 and run it.' + #13#10 +
    '2. If you already have ePhoto installed, uninstall it first (Windows Settings, Apps), then install the new one. Plustek advises this.' + #13#10 +
    '3. Plug in the scanner and follow Plustek''s steps, including the calibration with the white sheet.' + #13#10 +
    '4. Come back here and press Next.';

  Link := TNewStaticText.Create(PlustekStep);
  Link.Parent := PlustekStep.Surface;
  Link.Top := Intro.Top + Intro.Height + ScaleY(4);
  Link.Caption := 'Open Plustek''s ePhoto Z300 download page';
  Link.Cursor := crHand;
  Link.Font.Color := clBlue;
  Link.Font.Style := [fsUnderline];
  Link.OnClick := @PlustekLinkClick;

  PlustekBox := TNewCheckBox.Create(PlustekStep);
  PlustekBox.Parent := PlustekStep.Surface;
  PlustekBox.Top := Link.Top + ScaleY(30);
  PlustekBox.Width := PlustekStep.SurfaceWidth;
  PlustekBox.Caption := 'I''ve installed it';

  PlustekFound := TNewStaticText.Create(PlustekStep);
  PlustekFound.Parent := PlustekStep.Surface;
  PlustekFound.Top := PlustekBox.Top + ScaleY(26);
  PlustekFound.Font.Style := [fsBold];
  PlustekFound.Caption := '';
  if PlustekInstalled then
  begin
    PlustekBox.Checked := True;
    PlustekFound.Caption := 'Plustek software found';
  end;
end;

// Inno Setup has no constant for the Pictures folder: "userpics" does not exist and stopped setup with a runtime error.
// Explorer keeps the real path, OneDrive redirection included, under Shell Folders; fall back to %USERPROFILE%\Pictures.
function PicturesDir: String;
begin
  if not RegQueryStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders', 'My Pictures', Result)
     or (Result = '') then
    Result := GetEnv('USERPROFILE') + '\Pictures';
end;

procedure InitializeWizard;
var
  S: String;
begin
  CreatePlustekStep;

  HowPage := CreateInputOptionPage(PlustekStep.ID, 'How will you scan?',
    'Pick one or both. You can change this later: right-click the Recollect icon next to the clock, then Settings.',
    '', False, False);
  HowPage.Add('Plustek ePhoto saves my scans into a folder, and Recollect sends them (photos I copy into that folder are sent too, folders inside it included)');
  HowPage.Add('Recollect runs the scanner: I feed a photo and it scans by itself (close the Plustek ePhoto app while it runs)');
  HowPage.Values[0] := True;
  if RegQueryStringValue(HKCU, 'Software\Recollect Scan', 'UseFolder', S) then HowPage.Values[0] := S = '1';
  if RegQueryStringValue(HKCU, 'Software\Recollect Scan', 'Live', S) then HowPage.Values[1] := S = '1';

  FolderPage := CreateInputDirPage(HowPage.ID, 'Scan folder', 'Where should your scans be kept?',
    'Recollect sends each photo saved in this folder, then moves it into an "Uploaded" folder inside it.' + #13#10#13#10 +
    'If you scan with Plustek ePhoto, set ePhoto''s auto-save folder to this same folder.',
    False, 'Recollect Scans');
  FolderPage.Add('');
  if RegQueryStringValue(HKCU, 'Software\Recollect Scan', 'Folder', S) and (S <> '') then
    FolderPage.Values[0] := S
  else
    FolderPage.Values[0] := PicturesDir + '\Recollect Scans';

  HaveOldKey := FileExists(ExpandConstant('{userappdata}\Recollect Scan\settings.json'));
  if HaveOldKey then S := #13#10#13#10 + 'This computer already has a key. Leave the box empty to keep it.' else S := '';
  KeyPage := CreateInputQueryPage(FolderPage.ID, 'Your station key', 'Paste the key from recollect.family.',
    'On recollect.family, open Settings, find "Scan station (Windows)", and press "Make a scan station key". Copy the key and paste it here.' + S);
  KeyPage.Add('Station key:', False);
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Key, Msg: String;
begin
  Result := True;
  if (PlustekStep <> nil) and (CurPageID = PlustekStep.ID) and not PlustekBox.Checked then
    Result := MsgBox('You can install the Plustek software later (the Recollect icon''s menu has a link to it). Continue without it for now?',
      mbConfirmation, MB_YESNO) = IDYES
  else if (HowPage <> nil) and (CurPageID = HowPage.ID) and not HowPage.Values[0] and not HowPage.Values[1] then
  begin
    MsgBox('Pick at least one way of scanning.', mbError, MB_OK);
    Result := False;
  end
  else if (KeyPage <> nil) and (CurPageID = KeyPage.ID) then
  begin
    Key := Trim(KeyPage.Values[0]);
    KeyPage.Values[0] := Key;
    if (Key = '') and HaveOldKey then Exit;
    if not KeyLooksRight(Key) then
    begin
      MsgBox('That doesn''t look like a station key. Copy it again from recollect.family (it starts with rs_).', mbError, MB_OK);
      Result := False;
      Exit;
    end;
    Result := CheckKey(Key, Msg);
    if Result then MsgBox(Msg, mbInformation, MB_OK) else MsgBox(Msg, mbError, MB_OK);
  end;
end;

// ---- values for [Run] and [Registry] ----

function GetFolder(Param: String): String;
begin
  Result := RemoveBackslashUnlessRoot(Trim(FolderPage.Values[0]));
end;

function GetKeyFile(Param: String): String;
begin
  if Trim(KeyPage.Values[0]) = '' then Result := '' else Result := ExpandConstant('{tmp}\station-key.txt');
end;

function UseFolderFlag(Param: String): String;
begin
  if HowPage.Values[0] then Result := '1' else Result := '0';
end;

function LiveFlag(Param: String): String;
begin
  if HowPage.Values[1] then Result := '1' else Result := '0';
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  RC: Integer;
begin
  // an update: stop the running copy so its file can be replaced
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/f /im RecollectScan.exe', '', SW_HIDE, ewWaitUntilTerminated, RC);
  Result := '';
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssInstall then
  begin
    ForceDirectories(GetFolder(''));
    if Trim(KeyPage.Values[0]) <> '' then
      SaveStringToFile(GetKeyFile(''), Trim(KeyPage.Values[0]), False);
  end;
end;
