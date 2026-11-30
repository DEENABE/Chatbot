param(
  [Parameter(Mandatory = $true)]
  [string]$AudioPath,
  [string]$Culture = 'en-US'
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Speech

# Use the recogniser installed for the requested culture; else one for the same
# language (en-IN for en-US); else any English one; else whatever is installed.
# A hard-coded en-US failed outright on PCs that only have en-IN or en-GB.
$installed = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
$language = $Culture.Split('-')[0]
$info = $installed | Where-Object { $_.Culture.Name -eq $Culture } | Select-Object -First 1
if (-not $info) { $info = $installed | Where-Object { $_.Culture.TwoLetterISOLanguageName -eq $language } | Select-Object -First 1 }
if (-not $info) { $info = $installed | Where-Object { $_.Culture.TwoLetterISOLanguageName -eq 'en' } | Select-Object -First 1 }
if (-not $info) { $info = $installed | Select-Object -First 1 }
if (-not $info) { throw 'No Windows speech recogniser is installed.' }

$recognizer = New-Object System.Speech.Recognition.SpeechRecognitionEngine($info)
try {
  $grammar = New-Object System.Speech.Recognition.DictationGrammar
  $grammar.Name = 'dictation'
  $recognizer.LoadGrammar($grammar)
  $recognizer.SetInputToWaveFile($AudioPath)

  $recognizer.InitialSilenceTimeout = [TimeSpan]::FromSeconds(5)
  $recognizer.BabbleTimeout = [TimeSpan]::FromSeconds(3)
  $recognizer.EndSilenceTimeout = [TimeSpan]::FromSeconds(1.5)
  $recognizer.EndSilenceTimeoutAmbiguous = [TimeSpan]::FromSeconds(2)

  # Recognize() returns one phrase. Calling it once dropped everything said
  # after the first pause, so keep going until the whole recording is read:
  # at the end of the file Recognize() throws "No audio input is supplied".
  $parts = New-Object System.Collections.Generic.List[string]
  $confidences = New-Object System.Collections.Generic.List[double]
  $silent = 0
  for ($i = 0; $i -lt 200 -and $silent -lt 3; $i++) {
    try {
      $result = $recognizer.Recognize()
    } catch [System.InvalidOperationException] {
      break
    }
    if ($null -ne $result -and $result.Text) {
      $parts.Add($result.Text)
      $confidences.Add($result.Confidence)
      $silent = 0
    } else {
      $silent++
    }
  }

  $confidence = 0
  if ($confidences.Count) { $confidence = ($confidences | Measure-Object -Average).Average }
  @{
    text = ($parts -join ' ').Trim()
    confidence = [math]::Round($confidence, 3)
    culture = $info.Culture.Name
  } | ConvertTo-Json -Compress
} finally {
  $recognizer.Dispose()
}
