# Wingman PowerShell parse worker. Runs in the PowerShell run_shell uses
# (PowerShell 7, or Windows PowerShell 5.1 where 7 is not installed), so it
# must itself parse and run in both: no 7-only syntax here, and 7-only AST
# types are recognised by name, never by type literal.
# Started by src/script-check.js. Reads one JSON request per line on stdin and
# writes one framed JSON reply per line on stdout. It only PARSES scripts with
# [System.Management.Automation.Language.Parser]::ParseInput; it never runs,
# dot-sources or imports them. Get-Command / Get-Module -ListAvailable are
# used only to describe names (and are cached), in forms that import no module
# (Find-CommandInfo). To read whether a command has -WhatIf, only a module in a
# folder an administrator controls is imported; any other module's script
# files are parsed instead (Test-ModuleFunctionWhatIf).
#
# Request:  {"id":1,"textB64":"<utf-8 base64>","resolveTypes":false,"analyzer":false,"scriptInfo":false,"readOnly":false}
# readOnly adds what the read-only test needs (src/read-only-commands.js):
# method calls, file redirections, assignment targets, -WhatIf overrides, and
# per command its text, offsets, -WhatIf:$false and (with resolveTypes)
# whether it has -WhatIf.
# Reply:    "\u0001EDITH " + {"id":1,"ok":true,"result":{...}} | {"id":1,"ok":false,"error":"..."}
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
$VerbosePreference = 'SilentlyContinue'
$InformationPreference = 'SilentlyContinue'

$utf8 = New-Object System.Text.UTF8Encoding($false)
$reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$writer = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$writer.AutoFlush = $true
$frame = [string][char]1 + 'EDITH '

$MaxCommands = 2000
$MaxItems = 500

# Static alias table captured once (built-in aliases only: no profile runs).
# It is this PowerShell's own: in 7, curl and wget are programs, not
# Invoke-WebRequest (src/script-check.js reports that difference).
$aliasTable = @{}
foreach ($alias in (Get-Alias)) { $aliasTable[$alias.Name.ToLowerInvariant()] = $alias.Definition }
$kindCache = @{}
$whatIfCache = @{}
# -WhatIf as PowerShell accepts it: the name, a prefix of it, or the alias -wi.
$whatIfName = '^(wi|wh(a(t(i(f)?)?)?)?)$'
$moduleCache = @{}
$analyzerAvailable = $null

# Folders only an administrator can write: a module found there may be
# imported to read a command's parameters.
$trustedModuleRoots = @([Environment]::SystemDirectory, $PSHOME,
  [Environment]::GetFolderPath('ProgramFiles'), [Environment]::GetFolderPath('ProgramFilesX86')) |
  Where-Object { $_ } | ForEach-Object { $_.TrimEnd('\') + '\' }
$commandPrecedence = @{ 'Alias' = 0; 'Function' = 1; 'Filter' = 1; 'Cmdlet' = 2 }

# Looks a command name up without importing anything. Get-Command with an
# exact name imports the module that exports it (running that module's code);
# a wildcard-form name only reads module manifests and the analysis cache.
# Programs are looked up with module auto-loading off, which also imports nothing.
function Find-CommandInfo([string]$name) {
  if ($name -match '[*?\[\]`]' -or $name.Length -eq 0) { return $null }
  $pattern = $name.Substring(0, $name.Length - 1) + '[' + $name.Substring($name.Length - 1) + ']'
  $best = $null
  foreach ($candidate in @(Get-Command -Name $pattern -ErrorAction SilentlyContinue)) {
    $type = [string]$candidate.CommandType
    if (-not $commandPrecedence.ContainsKey($type)) { continue }
    if ($null -eq $best -or $commandPrecedence[$type] -lt $commandPrecedence[[string]$best.CommandType]) { $best = $candidate }
  }
  if ($best) { return $best }
  # Local to this function: Wingman's own commands still load as usual.
  $PSModuleAutoLoadingPreference = 'None'
  return Get-Command -Name $name -CommandType Application, ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
}

# A command from a module that is not loaded has no parameters yet. Its module
# is imported only from a folder in $trustedModuleRoots (importing one already
# loaded changes nothing). In PowerShell 7 it is imported with
# -SkipEditionCheck: a Windows PowerShell module from System32 is otherwise
# loaded through Windows PowerShell compatibility, which starts powershell.exe
# (blocked by policy on some machines, and never started by Wingman there).
function Get-ImportedCommandInfo($info) {
  $module = $info.Module
  if (-not $module -or -not $module.Path) { return $info }
  $path = [IO.Path]::GetFullPath($module.Path)
  if (-not ($trustedModuleRoots | Where-Object { $path.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) })) { return $info }
  $importArguments = @{ Name = $path; ErrorAction = 'Stop' }
  if ($PSVersionTable.PSVersion.Major -ge 6) { $importArguments.SkipEditionCheck = $true }
  try { Import-Module @importArguments } catch { return $info }
  $imported = Get-Command -Name ($module.Name + '\' + $info.Name) -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($imported) { return $imported }
  return $info
}

# Whether a module function that was not imported declares
# [CmdletBinding(SupportsShouldProcess)], read by parsing the module's script
# files (never running them). Bounded: 50 files of up to 2 MB.
function Test-ModuleFunctionWhatIf($info) {
  $base = [string]$info.Module.ModuleBase
  if (-not $base -or -not [IO.Directory]::Exists($base)) { return $false }
  try { $files = @([IO.Directory]::GetFiles($base, '*.ps*1', [IO.SearchOption]::AllDirectories) | Where-Object { $_ -match '\.psm?1$' } | Select-Object -First 50) }
  catch { return $false }
  foreach ($file in $files) {
    if ((New-Object System.IO.FileInfo $file).Length -gt 2MB) { continue }
    $tokens = $null; $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)
    $definitions = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $info.Name }, $true)
    foreach ($definition in $definitions) {
      $paramBlock = $definition.Body.ParamBlock
      if (-not $paramBlock) { continue }
      foreach ($attribute in $paramBlock.Attributes) {
        if ($attribute.TypeName.Name -notmatch '^(System\.Management\.Automation\.)?CmdletBinding(Attribute)?$') { continue }
        foreach ($argument in $attribute.NamedArguments) {
          if ($argument.ArgumentName -ne 'SupportsShouldProcess') { continue }
          if ($argument.ExpressionOmitted -or $argument.Argument.Extent.Text -match '^(\$true|1)$') { return $true }
        }
      }
    }
  }
  return $false
}

function Get-CommandKind([string]$name) {
  $key = $name.ToLowerInvariant()
  if ($kindCache.ContainsKey($key)) { return $kindCache[$key] }
  $kind = 'unknown'
  if ($name -match '[*?\[\]]') { $kind = 'unknown' }
  elseif ($name -match '[\\/]' -or $name -match '\.(ps1|psm1)$') { if ($name -match '\.ps1$') { $kind = 'script' } else { $kind = 'application' } }
  else {
    $info = Find-CommandInfo $name
    if ($info) {
      switch ([string]$info.CommandType) {
        'Cmdlet' { $kind = 'cmdlet' }
        'Function' { $kind = 'function' }
        'Filter' { $kind = 'function' }
        'Application' { $kind = 'application' }
        'ExternalScript' { $kind = 'script' }
        'Alias' { $kind = 'cmdlet' }
        default { $kind = ([string]$info.CommandType).ToLowerInvariant() }
      }
    }
  }
  # A name not found now may be a module installed later: look again next time.
  if ($kind -ne 'unknown') { $kindCache[$key] = $kind }
  return $kind
}

# Whether a command declares -WhatIf (request.readOnly with resolveTypes):
# change_preview runs only those under -WhatIf. Native programs never do.
function Test-CommandWhatIf([string]$name) {
  $key = $name.ToLowerInvariant()
  if ($whatIfCache.ContainsKey($key)) { return $whatIfCache[$key] }
  $result = $false
  $found = $false
  if ($name -notmatch '[*?\[\]]') {
    try {
      $info = Find-CommandInfo $name
      # An alias's ResolvedCommand would import its target's module: look the definition up instead.
      if ($info -and [string]$info.CommandType -eq 'Alias') { $info = Find-CommandInfo ([string]$info.Definition) }
      if ($info) { $info = Get-ImportedCommandInfo $info }
      $found = [bool]$info
      if ($info -and [string]$info.CommandType -notin 'Application', 'ExternalScript' -and $info.Parameters -and $info.Parameters.ContainsKey('WhatIf')) { $result = $true }
      # A function whose module was not imported has no parameters to read.
      elseif ($info -and [string]$info.CommandType -in 'Function', 'Filter' -and $info.Module) { $result = Test-ModuleFunctionWhatIf $info }
    } catch { $result = $false }
  }
  if ($found) { $whatIfCache[$key] = $result }
  return $result
}

# -WhatIf:$false (or any value but $true) written on the command.
function Test-WhatIfDisabled($command) {
  foreach ($element in $command.CommandElements) {
    if ($element -is [System.Management.Automation.Language.CommandParameterAst] -and $element.ParameterName -match $whatIfName -and $element.Argument -and $element.Argument.Extent.Text -notmatch '^(\$true|1)$') { return $true }
  }
  return $false
}

function Test-ModuleAvailable([string]$name) {
  $key = $name.ToLowerInvariant()
  if ($moduleCache.ContainsKey($key)) { return $moduleCache[$key] }
  $found = $false
  if ($name -match '[\\/]' -or $name -match '\.(psm1|psd1|dll)$') { $found = $null }
  else { $found = [bool](Get-Module -ListAvailable -Name $name -ErrorAction SilentlyContinue | Select-Object -First 1) }
  $moduleCache[$key] = $found
  return $found
}

function Get-ShortText([string]$text, [int]$limit = 200) {
  if ($null -eq $text) { return '' }
  $one = ($text -replace '\s+', ' ').Trim()
  if ($one.Length -gt $limit) { return $one.Substring(0, $limit - 3) + '...' }
  return $one
}

# A Windows PowerShell 5.1 parse error that is valid PowerShell 7 syntax:
# && and ||, ?? and ??=, ?: and ?. ?[ , a trailing & (background job) and a
# clean block after begin/process/end.
function Test-Ps7Error($parseError) {
  $text = [string]$parseError.Extent.Text
  if ($parseError.ErrorId -eq 'InvalidEndOfLine' -and ($text -eq '&&' -or $text -eq '||')) { return $true }
  if ($parseError.ErrorId -eq 'UnexpectedToken' -and ($text -eq '??' -or $text -eq '??=' -or $text -eq '?' -or $text.StartsWith('?.') -or $text.StartsWith('?['))) { return $true }
  if ($parseError.ErrorId -eq 'AmpersandNotAllowed' -and $text -eq '&') { return $true }
  if ($parseError.ErrorId -eq 'UnexpectedToken' -and $text -match '^clean\b') { return $true }
  return $false
}

# PowerShell 7-only syntax the PowerShell 7 parser accepted (empty in 5.1,
# whose parser reports it as errors instead). Checked by type and property
# name: the types do not exist in 5.1.
function Get-Ps7Syntax($ast) {
  $list = @()
  if ($PSVersionTable.PSVersion.Major -lt 6) { return , $list }
  $nodes = $ast.FindAll({ param($node)
      $typeName = $node.GetType().Name
      if ($typeName -eq 'PipelineChainAst' -or $typeName -eq 'TernaryExpressionAst') { return $true }
      if ($typeName -eq 'BinaryExpressionAst') { return ([string]$node.Operator -eq 'QuestionQuestion') }
      if ($typeName -eq 'AssignmentStatementAst') { return ([string]$node.Operator -eq 'QuestionQuestionEquals') }
      if ($node -is [System.Management.Automation.Language.MemberExpressionAst] -or $node -is [System.Management.Automation.Language.IndexExpressionAst]) { return [bool]$node.NullConditional }
      if ($node -is [System.Management.Automation.Language.PipelineBaseAst] -and $node.Background) { return $true }
      if ($node -is [System.Management.Automation.Language.NamedBlockAst]) { return ([string]$node.BlockKind -eq 'Clean') }
      return $false
    }, $true)
  foreach ($node in $nodes) {
    if ($list.Count -ge $MaxItems) { break }
    $typeName = $node.GetType().Name
    $extent = $node.Extent
    $kind = $null; $text = $null
    if ($typeName -eq 'PipelineChainAst') { $kind = 'pipeline-chain'; $text = if ([string]$node.Operator -eq 'OrOr') { '||' } else { '&&' } }
    elseif ($typeName -eq 'TernaryExpressionAst') { $kind = 'ternary'; $text = '? :' }
    elseif ($typeName -eq 'BinaryExpressionAst') { $kind = 'null-coalescing'; $text = '??' }
    elseif ($typeName -eq 'AssignmentStatementAst') { $kind = 'null-coalescing-assignment'; $text = '??=' }
    elseif ($node -is [System.Management.Automation.Language.IndexExpressionAst]) { $kind = 'null-conditional'; $text = '?[' }
    elseif ($node -is [System.Management.Automation.Language.MemberExpressionAst]) { $kind = 'null-conditional'; $text = '?.' }
    elseif ($node -is [System.Management.Automation.Language.NamedBlockAst]) { $kind = 'clean-block'; $text = 'clean' }
    if ($kind) { $list += , @{ kind = $kind; text = $text; line = $extent.StartLineNumber; column = $extent.StartColumnNumber } }
    # A chain can also run in the background: && ... & reports both.
    if ($node -is [System.Management.Automation.Language.PipelineBaseAst] -and $node.Background) {
      $list += , @{ kind = 'background'; text = '&'; line = $extent.EndLineNumber; column = $extent.EndColumnNumber }
    }
  }
  return , $list
}

# Static value of an argument, when it is a constant.
function Get-ElementInfo($element) {
  if ($element -is [System.Management.Automation.Language.CommandParameterAst]) {
    $info = @{ kind = 'parameter'; name = $element.ParameterName }
    if ($element.Argument) {
      $info.value = Get-ShortText $element.Argument.Extent.Text 500
      $info.constant = ($element.Argument -is [System.Management.Automation.Language.ConstantExpressionAst])
      if ($element.Argument -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $info.value = $element.Argument.Value }
    }
    return $info
  }
  if ($element -is [System.Management.Automation.Language.VariableExpressionAst] -and $element.Splatted) {
    return @{ kind = 'splat'; variable = $element.VariablePath.UserPath }
  }
  if ($element -is [System.Management.Automation.Language.StringConstantExpressionAst]) {
    return @{ kind = 'argument'; value = $element.Value; constant = $true; quoted = ([string]$element.StringConstantType -ne 'BareWord') }
  }
  if ($element -is [System.Management.Automation.Language.ConstantExpressionAst]) {
    return @{ kind = 'argument'; value = [string]$element.Value; constant = $true; quoted = $false }
  }
  $quoted = $element -is [System.Management.Automation.Language.ExpandableStringExpressionAst]
  return @{ kind = 'argument'; value = Get-ShortText $element.Extent.Text 500; constant = $false; quoted = $quoted }
}

# Hashtable literals assigned to variables: $p = @{ Path = 'x'; Recurse = $true }
function Get-SplatTables($ast) {
  $tables = @{}
  $assignments = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.AssignmentStatementAst] }, $true)
  foreach ($assignment in $assignments) {
    if (-not ($assignment.Left -is [System.Management.Automation.Language.VariableExpressionAst])) { continue }
    $hash = $assignment.Right.Find({ param($node) $node -is [System.Management.Automation.Language.HashtableAst] }, $true)
    if (-not $hash) { continue }
    $pairs = @()
    foreach ($pair in $hash.KeyValuePairs) {
      $keyAst = $pair.Item1
      $key = if ($keyAst -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $keyAst.Value } else { $keyAst.Extent.Text }
      $valueText = Get-ShortText $pair.Item2.Extent.Text 500
      $valueAst = $pair.Item2.Find({ param($node) $node -is [System.Management.Automation.Language.StringConstantExpressionAst] }, $true)
      $value = if ($valueAst -and $valueAst.Extent.Text.Length -ge $valueText.Length - 2) { $valueAst.Value } else { $valueText }
      $pairs += , @{ name = $key; value = $value }
    }
    $tables[$assignment.Left.VariablePath.UserPath.ToLowerInvariant()] = $pairs
  }
  return $tables
}

function Get-Depth($node) {
  $depth = 0
  $parent = $node.Parent
  while ($parent) {
    if ($parent -is [System.Management.Automation.Language.ScriptBlockAst]) { $depth++ }
    $parent = $parent.Parent
  }
  return $depth
}

# Script-level param() block and comment-based help (request.scriptInfo).
function Get-AttributeValue($expression) {
  if ($null -eq $expression) { return $null }
  try { return $expression.SafeGetValue() } catch { return (Get-ShortText $expression.Extent.Text 200) }
}

function Get-ScriptParameters($ast) {
  $list = @()
  if (-not $ast.ParamBlock) { return , $list }
  foreach ($parameter in $ast.ParamBlock.Parameters) {
    $info = @{ name = $parameter.Name.VariablePath.UserPath; type = $null; static_type = $parameter.StaticType.FullName
      mandatory = $false; position = $null; help_message = $null; validate_set = $null; validate_range = $null
      validate_pattern = $null; aliases = @(); default = $null; line = $parameter.Extent.StartLineNumber }
    if ($parameter.DefaultValue) { $info.default = Get-ShortText $parameter.DefaultValue.Extent.Text 200 }
    foreach ($attribute in $parameter.Attributes) {
      if ($attribute -is [System.Management.Automation.Language.TypeConstraintAst]) {
        if (-not $info.type) { $info.type = $attribute.TypeName.FullName }
        continue
      }
      if (-not ($attribute -is [System.Management.Automation.Language.AttributeAst])) { continue }
      $attributeName = ($attribute.TypeName.FullName -replace '^System\.Management\.Automation\.', '' -replace 'Attribute$', '').ToLowerInvariant()
      switch ($attributeName) {
        'parameter' {
          foreach ($named in $attribute.NamedArguments) {
            $argumentName = $named.ArgumentName.ToLowerInvariant()
            $value = if ($named.ExpressionOmitted) { $true } else { Get-AttributeValue $named.Argument }
            if ($argumentName -eq 'mandatory') { $info.mandatory = [bool]$value }
            elseif ($argumentName -eq 'position') { $info.position = $value }
            elseif ($argumentName -eq 'helpmessage') { $info.help_message = [string]$value }
          }
        }
        'validateset' { $info.validate_set = @($attribute.PositionalArguments | ForEach-Object { [string](Get-AttributeValue $_) }) }
        'validaterange' { $info.validate_range = @($attribute.PositionalArguments | ForEach-Object { Get-AttributeValue $_ }) }
        'validatepattern' { if ($attribute.PositionalArguments.Count) { $info.validate_pattern = [string](Get-AttributeValue $attribute.PositionalArguments[0]) } }
        'alias' { $info.aliases = @($attribute.PositionalArguments | ForEach-Object { [string](Get-AttributeValue $_) }) }
      }
    }
    $list += , $info
  }
  return , $list
}

function Get-ScriptHelp($ast) {
  $help = $null
  try { $help = $ast.GetHelpContent() } catch { $help = $null }
  if (-not $help) { return $null }
  $parameterHelp = @{}
  foreach ($key in $help.Parameters.Keys) { $parameterHelp[$key] = Get-ShortText $help.Parameters[$key] 500 }
  return @{ synopsis = (Get-ShortText $help.Synopsis 500); description = (Get-ShortText $help.Description 2000)
    parameters = $parameterHelp; examples = @($help.Examples).Count }
}

# File redirections (request.readOnly): > file, 2>> file, also > $null.
function Get-FileRedirections($ast) {
  $list = @()
  foreach ($node in $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FileRedirectionAst] }, $true)) {
    if ($list.Count -ge $MaxCommands) { break }
    $list += , @{ line = $node.Extent.StartLineNumber; text = (Get-ShortText $node.Extent.Text 200); target = (Get-ShortText $node.Location.Extent.Text 200) }
  }
  return , $list
}

# What can switch a -WhatIf dry run off without a visible -WhatIf:$false
# (request.readOnly): an assignment to $WhatIfPreference or
# $PSDefaultParameterValues (or to a WhatIf entry of any table), and a
# hashtable with a WhatIf key (splatted).
function Get-WhatIfOverrides($ast) {
  $list = @()
  foreach ($node in $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.AssignmentStatementAst] }, $true)) {
    if ($node.Left.Extent.Text -match 'WhatIf|PSDefaultParameterValues') { $list += , @{ line = $node.Extent.StartLineNumber; text = (Get-ShortText $node.Extent.Text 200) } }
  }
  foreach ($node in $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.HashtableAst] }, $true)) {
    foreach ($pair in $node.KeyValuePairs) {
      if (([string]$pair.Item1.Extent.Text).Trim([char]39, [char]34) -match $whatIfName) { $list += , @{ line = $pair.Item1.Extent.StartLineNumber; text = (Get-ShortText $node.Extent.Text 200) } }
    }
  }
  return , $list
}

# What assignments write to (request.readOnly), one entry per target: a
# variable by its path ($x is "x", $env:Path "env:Path", ${C:\x.txt}
# "C:\x.txt"); a property, an element or anything else is target 'other'.
# ++ and --, the variable of a foreach loop and a parameter are set too.
function Get-Assignments($ast) {
  $list = @()
  $nodes = $ast.FindAll({ param($node)
      $node -is [System.Management.Automation.Language.AssignmentStatementAst] -or $node -is [System.Management.Automation.Language.UnaryExpressionAst] -or
      $node -is [System.Management.Automation.Language.ForEachStatementAst] -or $node -is [System.Management.Automation.Language.ParameterAst] }, $true)
  foreach ($node in $nodes) {
    # 'other' is never read-only, so what is left out is not passed.
    if ($list.Count -ge $MaxCommands) { $list += , @{ line = $node.Extent.StartLineNumber; text = '(more assignments)'; target = 'other'; variable = $null }; break }
    $left = $null
    if ($node -is [System.Management.Automation.Language.AssignmentStatementAst]) { $left = $node.Left }
    elseif ($node -is [System.Management.Automation.Language.ForEachStatementAst]) { $left = $node.Variable }
    elseif ($node -is [System.Management.Automation.Language.ParameterAst]) { $left = $node.Name }
    elseif ([string]$node.TokenKind -match 'PlusPlus|MinusMinus') { $left = $node.Child }
    if ($null -eq $left) { continue }
    # $a, $b = ... sets each; [int]$a = ... sets $a.
    $pending = New-Object System.Collections.Stack
    $pending.Push($left)
    while ($pending.Count -gt 0) {
      $part = $pending.Pop()
      if ($part -is [System.Management.Automation.Language.ArrayLiteralAst]) { foreach ($item in $part.Elements) { $pending.Push($item) }; continue }
      if ($part -is [System.Management.Automation.Language.AttributedExpressionAst]) { $pending.Push($part.Child); continue }
      $entry = @{ line = $node.Extent.StartLineNumber; text = (Get-ShortText $node.Extent.Text 200); target = 'other'; variable = $null }
      if ($part -is [System.Management.Automation.Language.VariableExpressionAst]) { $entry.target = 'variable'; $entry.variable = $part.VariablePath.UserPath }
      $list += , $entry
    }
  }
  return , $list
}

# A variable's name without its scope ($script:x is x), lowercase.
function Get-VariableKey([string]$path) {
  return ($path -replace '^(global|script|local|private|using):', '').ToLowerInvariant()
}

# The texts an expression always has: one string or number, or an array of
# them ('a', 'b'), as written. $null for anything else.
function Get-ConstantTexts($node) {
  while ($true) {
    if ($node -is [System.Management.Automation.Language.PipelineAst] -and $node.PipelineElements.Count -eq 1) { $node = $node.PipelineElements[0]; continue }
    if ($node -is [System.Management.Automation.Language.CommandExpressionAst] -and $node.Redirections.Count -eq 0) { $node = $node.Expression; continue }
    if ($node -is [System.Management.Automation.Language.ParenExpressionAst]) { $node = $node.Pipeline; continue }
    break
  }
  if ($node -is [System.Management.Automation.Language.StringConstantExpressionAst]) { return , @([string]$node.Value) }
  if ($node -is [System.Management.Automation.Language.ConstantExpressionAst]) { return , @([string]$node.Value) }
  if ($node -is [System.Management.Automation.Language.ArrayLiteralAst]) {
    $texts = @()
    foreach ($item in $node.Elements) {
      if ($item -is [System.Management.Automation.Language.StringConstantExpressionAst] -or $item -is [System.Management.Automation.Language.ConstantExpressionAst]) { $texts += , [string]$item.Value }
      else { return $null }
    }
    return , $texts
  }
  return $null
}

# The variable an assignment's target sets or changes: $x, [int]$x, and the
# variable under $x.Name or $x[0]. $null when there is none.
function Get-TargetVariable($node) {
  while ($node) {
    if ($node -is [System.Management.Automation.Language.VariableExpressionAst]) { return $node }
    if ($node -is [System.Management.Automation.Language.AttributedExpressionAst]) { $node = $node.Child; continue }
    if ($node -is [System.Management.Automation.Language.MemberExpressionAst]) { $node = $node.Expression; continue }
    if ($node -is [System.Management.Automation.Language.IndexExpressionAst]) { $node = $node.Target; continue }
    return $null
  }
  return $null
}

# How the script sets the variables named in $names (keys from
# Get-VariableKey), for the call operator (& $v, . $v): name -> @{ values;
# built }. values are the constant texts plain assignments give it ($v =
# 'C:\x.exe'); built is true when it is set any other way: an expression,
# +=, a property or an element, a foreach loop, a parameter, [ref], or a
# command that is given its name (Set-Variable v, -OutVariable v). A name
# the script never sets is not in the result: its value comes from outside.
function Add-VariableWrite($writes, $names, $variable, $texts) {
  $key = Get-VariableKey $variable
  if (-not $names.ContainsKey($key)) { return }
  if (-not $writes.ContainsKey($key)) { $writes[$key] = @{ values = @(); built = $false } }
  if ($null -eq $texts) { $writes[$key].built = $true } else { $writes[$key].values += $texts }
}

function Get-VariableWrites($ast, $names) {
  $writes = @{}
  $nodes = $ast.FindAll({ param($node)
      $node -is [System.Management.Automation.Language.AssignmentStatementAst] -or $node -is [System.Management.Automation.Language.UnaryExpressionAst] -or
      $node -is [System.Management.Automation.Language.ForEachStatementAst] -or $node -is [System.Management.Automation.Language.ParameterAst] -or
      $node -is [System.Management.Automation.Language.ConvertExpressionAst] -or $node -is [System.Management.Automation.Language.StringConstantExpressionAst] }, $true)
  foreach ($node in $nodes) {
    if ($node -is [System.Management.Automation.Language.AssignmentStatementAst]) {
      $several = $node.Left -is [System.Management.Automation.Language.ArrayLiteralAst]
      $targets = if ($several) { $node.Left.Elements } else { @($node.Left) }
      foreach ($target in $targets) {
        $variable = Get-TargetVariable $target
        if (-not $variable) { continue }
        $inner = $target
        while ($inner -is [System.Management.Automation.Language.AttributedExpressionAst]) { $inner = $inner.Child }
        # Only "$v = <constant>" gives $v a text that is known.
        $plain = -not $several -and [string]$node.Operator -eq 'Equals' -and $inner -is [System.Management.Automation.Language.VariableExpressionAst]
        $texts = if ($plain) { Get-ConstantTexts $node.Right } else { $null }
        Add-VariableWrite $writes $names $variable.VariablePath.UserPath $texts
      }
    } elseif ($node -is [System.Management.Automation.Language.UnaryExpressionAst]) {
      $variable = Get-TargetVariable $node.Child
      if ([string]$node.TokenKind -match 'PlusPlus|MinusMinus' -and $variable) { Add-VariableWrite $writes $names $variable.VariablePath.UserPath $null }
    } elseif ($node -is [System.Management.Automation.Language.ForEachStatementAst]) {
      Add-VariableWrite $writes $names $node.Variable.VariablePath.UserPath (Get-ConstantTexts $node.Condition)
    } elseif ($node -is [System.Management.Automation.Language.ParameterAst]) {
      Add-VariableWrite $writes $names $node.Name.VariablePath.UserPath $null
    } elseif ($node -is [System.Management.Automation.Language.ConvertExpressionAst]) {
      $variable = Get-TargetVariable $node.Child
      if ($variable -and $node.Type.TypeName.FullName -match '^(System\.Management\.Automation\.PSReference|ref)$') { Add-VariableWrite $writes $names $variable.VariablePath.UserPath $null }
    } else {
      # A command or a method given the variable's name can set it
      # (Set-Variable v, -OutVariable v, Set-Item variable:v, PSVariable.Set('v')).
      # A text standing as a value ($v = 'x', 'a', 'b') names nothing.
      $parent = $node.Parent
      $isCommandName = $parent -is [System.Management.Automation.Language.CommandAst] -and $parent.CommandElements[0] -eq $node
      $isValue = $parent -is [System.Management.Automation.Language.CommandExpressionAst] -or $parent -is [System.Management.Automation.Language.ArrayLiteralAst]
      if (-not $isCommandName -and -not $isValue) { Add-VariableWrite $writes $names ([string]$node.Value -replace '^variable:\\?', '') $null }
    }
  }
  return $writes
}

# Values PowerShell gives a variable itself: the pipeline object, the
# arguments of a script or function, its input.
$automaticInputs = @{ '_' = $true; 'psitem' = $true; 'args' = $true; 'input' = $true; 'this' = $true }

# What a name already runs, for Get-ShadowingFunctions: 'alias', the kind
# of a command this PowerShell has loaded or finds on PATH, or 'unknown'.
# This runs on the run_shell gate, so it searches no modules: a module
# search waits on PowerShell's module analysis cache, which can take many
# seconds where that cache is cold. The cmdlets the built-in aliases name
# (Get-ChildItem, Remove-Item...) count as existing.
$aliasTargets = @{}
foreach ($target in $aliasTable.Values) { $aliasTargets[([string]$target).ToLowerInvariant()] = $true }
$existingCache = @{}
function Get-ExistingCommandKind([string]$name) {
  $key = $name.ToLowerInvariant()
  if ($aliasTable.ContainsKey($key)) { return 'alias' }
  if ($aliasTargets.ContainsKey($key)) { return 'cmdlet' }
  if ($existingCache.ContainsKey($key)) { return $existingCache[$key] }
  if ($name -match '[*?\[\]`]' -or $name.Length -eq 0) { return 'unknown' }
  # Nothing is imported or searched to answer. Get-Command searches the
  # modules for a name it does not find, and GetCommand reads the preference
  # of the global scope only, so it is set there for the lookup and put back.
  $hadPreference = Test-Path -LiteralPath 'variable:global:PSModuleAutoLoadingPreference'
  $savedPreference = $global:PSModuleAutoLoadingPreference
  $global:PSModuleAutoLoadingPreference = 'None'
  $found = $null
  try {
    $found = $ExecutionContext.InvokeCommand.GetCommand($name, [System.Management.Automation.CommandTypes]'Application, ExternalScript')
    if (-not $found) { $found = $ExecutionContext.InvokeCommand.GetCommand($name, [System.Management.Automation.CommandTypes]'Cmdlet, Function, Filter') }
  } catch { $found = $null }
  finally {
    if ($hadPreference) { $global:PSModuleAutoLoadingPreference = $savedPreference }
    else { Remove-Variable -Name PSModuleAutoLoadingPreference -Scope Global -ErrorAction SilentlyContinue }
  }
  if (-not $found) { return 'unknown' }
  $kind = ([string]$found.CommandType).ToLowerInvariant()
  $existingCache[$key] = $kind
  return $kind
}

# Functions the script defines under the name of a command that exists: a
# later call of that name, also in a later run_shell call of the chat's
# session, runs the script's function instead. At most 50 names.
function Get-ShadowingFunctions($ast) {
  $list = @()
  $seen = @{}
  foreach ($node in $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)) {
    $name = $node.Name -replace '^(global|script|local|private):', ''
    $key = $name.ToLowerInvariant()
    if ($seen.ContainsKey($key)) { continue }
    $seen[$key] = $true
    if ($seen.Count -gt 50) { break }
    $kind = Get-ExistingCommandKind $name
    if ($kind -ne 'unknown') { $list += , @{ name = $name; line = $node.Extent.StartLineNumber; kind = $kind } }
  }
  return , $list
}

# The script's own functions a call is sure to reach: name (lowercase) and
# the offset from which the function exists. Only a definition that is a
# statement of the script's top level has certainly run by then; one in a
# branch, a loop, another function or a block with its own scope may not
# have. The definitions a script starts with all exist before anything in
# it is called, so they may call each other in any order. A script with
# named blocks (begin, process, end) does not run in the order it is
# written, so it has none.
function Get-OwnFunctions($ast) {
  $own = @{}
  if (-not $ast.EndBlock -or -not $ast.EndBlock.Unnamed) { return $own }
  $first = $null
  $leading = $true
  foreach ($statement in $ast.EndBlock.Statements) {
    if ($null -eq $first) { $first = $statement.Extent.StartOffset }
    if (-not ($statement -is [System.Management.Automation.Language.FunctionDefinitionAst])) { $leading = $false; continue }
    $key = $statement.Name.ToLowerInvariant()
    if ($own.ContainsKey($key)) { continue }
    if ($leading) { $own[$key] = $first } else { $own[$key] = $statement.Extent.EndOffset }
  }
  return $own
}

# Commands that run a script block given to them in another runspace,
# process or computer (or later, as an event action), where the script's own
# functions do not exist.
$elsewhereCommands = @{}
foreach ($name in 'Start-Job', 'Start-ThreadJob', 'Invoke-Command', 'Register-ObjectEvent', 'Register-EngineEvent',
  'Register-WmiEvent', 'Register-CimIndicationEvent', 'Register-ScheduledJob', 'New-PSSession', 'Enter-PSSession') { $elsewhereCommands[$name.ToLowerInvariant()] = $true }

# Code that may run before the statements above it, or where the script's
# functions do not exist: a trap (it serves its whole scope), a class or a
# configuration (defined before the script starts), a workflow, a pipeline
# run in the background (a trailing &, PowerShell 7: a job), a block given
# to a job, remoting or event command ($elsewhereCommands), and a block given
# to a command with a -Parallel (ForEach-Object -Parallel: other runspaces)
# or -ScriptBlock parameter.
function Test-OutsideOwnFunctions($node) {
  for ($parent = $node.Parent; $parent; $parent = $parent.Parent) {
    if ($parent -is [System.Management.Automation.Language.TrapStatementAst] -or $parent -is [System.Management.Automation.Language.TypeDefinitionAst] -or
      $parent -is [System.Management.Automation.Language.ConfigurationDefinitionAst]) { return $true }
    if ($parent -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $parent.IsWorkflow) { return $true }
    # Background exists only in PowerShell 7 (in 5.1 a trailing & is a parse error).
    if ($parent -is [System.Management.Automation.Language.PipelineBaseAst] -and $parent.Background) { return $true }
    if ($parent -is [System.Management.Automation.Language.CommandAst]) {
      $parentName = $parent.GetCommandName()
      if ($parentName) {
        $parentKey = $parentName.ToLowerInvariant()
        if ($aliasTable.ContainsKey($parentKey)) { $parentKey = ([string]$aliasTable[$parentKey]).ToLowerInvariant() }
        if ($elsewhereCommands.ContainsKey($parentKey)) { return $true }
      }
      foreach ($element in $parent.CommandElements) {
        if (-not ($element -is [System.Management.Automation.Language.CommandParameterAst])) { continue }
        $parameterName = $element.ParameterName.ToLowerInvariant()
        if ($parameterName -match '^pa') { return $true }
        if ($parameterName.Length -ge 2 -and ('scriptblock'.StartsWith($parameterName) -or $parameterName -eq 'sb')) { return $true }
      }
    }
  }
  return $false
}

function Invoke-Parse($request) {
  # Names resolve against Wingman's module path as it is now, not as it was
  # when the worker started.
  if ($request.modulePath -and $request.modulePath -ne $env:PSModulePath) {
    $env:PSModulePath = [string]$request.modulePath
    $kindCache.Clear(); $whatIfCache.Clear(); $moduleCache.Clear()
  }
  $bytes = [Convert]::FromBase64String([string]$request.textB64)
  $text = $utf8.GetString($bytes)
  $tokens = $null
  $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$tokens, [ref]$errors)

  $errorList = @()
  foreach ($parseError in $errors) {
    $errorList += , @{
      message = $parseError.Message; id = $parseError.ErrorId
      line = $parseError.Extent.StartLineNumber; column = $parseError.Extent.StartColumnNumber
      text = Get-ShortText $parseError.Extent.Text 120; ps7 = (Test-Ps7Error $parseError)
    }
  }

  $functions = @()
  foreach ($fn in $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)) { $functions += , $fn.Name }
  $ownFunctions = Get-OwnFunctions $ast
  $splats = Get-SplatTables $ast

  $commands = New-Object System.Collections.Generic.List[object]
  $members = New-Object System.Collections.Generic.List[object]
  $scripts = @()
  $modules = @()
  $dynamic = @()
  $commandAsts = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] }, $true))
  $truncated = $commandAsts.Count -gt $MaxCommands
  # The variables the call operator runs (& $v, . $v), and how the script sets them.
  $calledVariables = @{}
  foreach ($command in $commandAsts) {
    $first = $command.CommandElements[0]
    if ($first -is [System.Management.Automation.Language.VariableExpressionAst]) { $calledVariables[(Get-VariableKey $first.VariablePath.UserPath)] = $true }
  }
  $variableWrites = if ($calledVariables.Count) { Get-VariableWrites $ast $calledVariables } else { @{} }
  foreach ($command in ($commandAsts | Select-Object -First $MaxCommands)) {
    $operator = switch ([string]$command.InvocationOperator) { 'Ampersand' { '&' } 'Dot' { '.' } default { '' } }
    $written = $command.GetCommandName()
    $first = $command.CommandElements[0]
    $elements = @()
    foreach ($element in ($command.CommandElements | Select-Object -Skip 1)) {
      $info = Get-ElementInfo $element
      if ($info.kind -eq 'splat' -and $splats.ContainsKey($info.variable.ToLowerInvariant())) { $info.entries = $splats[$info.variable.ToLowerInvariant()] }
      $elements += , $info
    }
    $entry = @{ line = $command.Extent.StartLineNumber; invocation = $operator; elements = $elements; depth = (Get-Depth $command) }
    if ($request.readOnly) {
      $entry.text = Get-ShortText $command.Extent.Text 200
      $entry.start = $command.Extent.StartOffset
      $entry.end = $command.Extent.EndOffset
      $entry.whatifDisabled = Test-WhatIfDisabled $command
    }
    if ($null -eq $written) {
      $entry.name = Get-ShortText $first.Extent.Text 120
      $entry.resolved = $null
      $entry.kind = 'dynamic'
      $isBlock = $first -is [System.Management.Automation.Language.ScriptBlockExpressionAst]
      $isVariable = $first -is [System.Management.Automation.Language.VariableExpressionAst]
      $call = @{ kind = 'call-operator'; line = $entry.line; text = $entry.name; variable = $isVariable }
      if ($isVariable) {
        # built: the script builds the name it runs ($c = 'Stop-' + 'Computer';
        # & $c), or it is the pipeline's object or an argument. Constant
        # texts are the commands it runs, aliases resolved, so they are
        # checked like commands written out.
        $key = Get-VariableKey $first.VariablePath.UserPath
        $write = $variableWrites[$key]
        if ($automaticInputs.ContainsKey($key) -or ($write -and $write.built)) { $call.built = $true }
        elseif ($write) {
          $entry.targets = @()
          foreach ($text in $write.values) {
            $targetKey = ([string]$text).ToLowerInvariant()
            $target = if ($aliasTable.ContainsKey($targetKey)) { [string]$aliasTable[$targetKey] } else { [string]$text }
            $entry.targets += , $target
            if ($target -match '\.ps1$') { $scripts += , @{ path = $target; dotSourced = ($operator -eq '.'); via = 'invoke'; line = $entry.line } }
          }
        }
      }
      if (-not $isBlock) { $dynamic += , $call }
    } else {
      $entry.name = $written
      $resolved = $written
      $key = $written.ToLowerInvariant()
      $entry.alias = $false
      # PowerShell looks for an alias before a function of the same name.
      if ($aliasTable.ContainsKey($key)) { $resolved = $aliasTable[$key]; $entry.alias = $true }
      $entry.resolved = $resolved
      $ownFrom = $ownFunctions[$resolved.ToLowerInvariant()]
      if ($null -ne $ownFrom -and $ownFrom -le $command.Extent.StartOffset -and -not (Test-OutsideOwnFunctions $command)) { $entry.kind = 'script-function' }
      elseif ($request.resolveTypes) {
        $entry.kind = Get-CommandKind $resolved
        if ($request.readOnly) { $entry.whatif = Test-CommandWhatIf $resolved }
      }
      else { $entry.kind = $null }
      $lower = $resolved.ToLowerInvariant()
      if ($lower -eq 'invoke-expression') {
        $arg = $command.CommandElements | Select-Object -Skip 1 | Where-Object { -not ($_ -is [System.Management.Automation.Language.CommandParameterAst]) } | Select-Object -First 1
        $constant = $arg -is [System.Management.Automation.Language.StringConstantExpressionAst]
        $dynamic += , @{ kind = 'invoke-expression'; line = $entry.line; text = (Get-ShortText $command.Extent.Text 120); constant = $constant }
      }
      if ($lower -eq 'import-module' -or $lower -eq 'using-module') {
        $nameArg = $null
        for ($i = 1; $i -lt $command.CommandElements.Count; $i++) {
          $element = $command.CommandElements[$i]
          if ($element -is [System.Management.Automation.Language.CommandParameterAst]) {
            if ('name'.StartsWith($element.ParameterName.ToLowerInvariant()) -and $element.ParameterName.Length -ge 1) {
              if ($element.Argument) { $nameArg = $element.Argument } elseif ($i + 1 -lt $command.CommandElements.Count) { $nameArg = $command.CommandElements[$i + 1] }
              break
            }
            continue
          }
          if (-not $nameArg) { $nameArg = $element; break }
        }
        if ($nameArg) {
          $moduleName = if ($nameArg -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $nameArg.Value } else { Get-ShortText $nameArg.Extent.Text 200 }
          $modules += , @{ name = $moduleName; source = 'import-module'; line = $entry.line; constant = ($nameArg -is [System.Management.Automation.Language.StringConstantExpressionAst]) }
        }
      }
      if ($resolved -match '\.ps1$') { $scripts += , @{ path = $resolved; dotSourced = ($operator -eq '.'); via = 'invoke'; line = $entry.line } }
      # A script given to powershell / pwsh (-File x.ps1, pwsh x.ps1) is found
      # from these elements by src/script-check.js (powerShellCliScript).
    }
    $commands.Add($entry)
  }

  # [Type]::Member(...) calls, type literals and casts.
  $types = @()
  $seenTypes = @{}
  foreach ($node in $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.TypeExpressionAst] -or $node -is [System.Management.Automation.Language.TypeConstraintAst] }, $true)) {
    $typeName = $node.TypeName.FullName
    $member = $null
    $parent = $node.Parent
    if ($node -is [System.Management.Automation.Language.TypeExpressionAst] -and $parent -is [System.Management.Automation.Language.MemberExpressionAst] -and $parent.Expression -eq $node) {
      $member = if ($parent.Member -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $parent.Member.Value } else { Get-ShortText $parent.Member.Extent.Text 80 }
      if ($typeName -match '^(System\.Management\.Automation\.)?scriptblock$' -and $member -eq 'Create') {
        $dynamic += , @{ kind = 'scriptblock-create'; line = $node.Extent.StartLineNumber; text = (Get-ShortText $parent.Extent.Text 120) }
      }
    }
    $typeKey = "$typeName::$member".ToLowerInvariant()
    if ($seenTypes.ContainsKey($typeKey) -or $types.Count -ge $MaxItems) { continue }
    $seenTypes[$typeKey] = $true
    $types += , @{ name = $typeName; member = $member; line = $node.Extent.StartLineNumber }
  }
  foreach ($node in $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.InvokeMemberExpressionAst] }, $true)) {
    $memberName = if ($node.Member -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $node.Member.Value } else { '' }
    $target = $node.Expression.Extent.Text
    if ($request.readOnly) {
      if ($members.Count -lt $MaxCommands) {
        $members.Add(@{ line = $node.Extent.StartLineNumber; text = (Get-ShortText $node.Extent.Text 200); name = [string]$node.Member.Extent.Text; static = [bool]$node.Static })
      } else { $truncated = $true }
    }
    if (($memberName -eq 'InvokeScript' -or $memberName -eq 'NewScriptBlock') -and $target -match 'ExecutionContext') {
      $dynamic += , @{ kind = 'invoke-command-string'; line = $node.Extent.StartLineNumber; text = (Get-ShortText $node.Extent.Text 120) }
    }
  }

  $requirements = $ast.ScriptRequirements
  $requires = @{ version = $null; runAsAdministrator = $false; modules = @(); editions = @() }
  if ($requirements) {
    if ($requirements.RequiredPSVersion) { $requires.version = $requirements.RequiredPSVersion.ToString() }
    $requires.runAsAdministrator = [bool]$requirements.IsElevationRequired
    foreach ($spec in $requirements.RequiredModules) {
      $version = if ($spec.Version) { $spec.Version.ToString() } elseif ($spec.RequiredVersion) { $spec.RequiredVersion.ToString() } else { $null }
      $requires.modules += , $spec.Name
      $modules += , @{ name = $spec.Name; version = $version; source = 'requires'; constant = $true }
    }
    foreach ($edition in $requirements.RequiredPSEditions) { $requires.editions += , $edition }
  }
  foreach ($using in $ast.UsingStatements) {
    if ([string]$using.UsingStatementKind -eq 'Module') {
      $moduleName = if ($using.ModuleSpecification) { $using.ModuleSpecification.Extent.Text } else { $using.Name.Value }
      $modules += , @{ name = $moduleName; source = 'using'; line = $using.Extent.StartLineNumber; constant = $true }
    }
  }
  if ($request.resolveTypes) {
    foreach ($module in $modules) { if ($module.constant) { $module.available = Test-ModuleAvailable ([string]$module.name) } }
  }

  $blocks = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.ScriptBlockAst] }, $true))
  $maxDepth = 0
  foreach ($block in $blocks) { $depth = Get-Depth $block; if ($depth -gt $maxDepth) { $maxDepth = $depth } }

  $result = @{
    errors = $errorList; ps7Syntax = (Get-Ps7Syntax $ast); commands = $commands; functions = $functions; scripts = $scripts; modules = $modules
    dynamic = $dynamic; types = $types; requires = $requires; truncated = $truncated; shadows = (Get-ShadowingFunctions $ast)
    scriptBlocks = @{ count = $blocks.Count; maxDepth = $maxDepth }
  }
  if ($request.readOnly) {
    $result.members = $members
    $result.redirects = Get-FileRedirections $ast
    $result.assignments = Get-Assignments $ast
    $result.whatifOverrides = Get-WhatIfOverrides $ast
  }
  if ($request.scriptInfo) {
    $result.parameters = Get-ScriptParameters $ast
    $result.help = Get-ScriptHelp $ast
    $result.hasParamBlock = [bool]$ast.ParamBlock
  }
  if ($request.analyzer) { $result.analyzer = Invoke-Analyzer $text }
  return $result
}

function Invoke-Analyzer([string]$text) {
  if ($null -eq $script:analyzerAvailable) {
    $script:analyzerAvailable = [bool](Get-Module -ListAvailable -Name PSScriptAnalyzer -ErrorAction SilentlyContinue | Select-Object -First 1)
  }
  if (-not $script:analyzerAvailable) { return @{ available = $false } }
  $diagnostics = @()
  try {
    foreach ($record in (Invoke-ScriptAnalyzer -ScriptDefinition $text -ErrorAction SilentlyContinue | Select-Object -First $MaxItems)) {
      $diagnostics += , @{ rule = $record.RuleName; severity = [string]$record.Severity; line = $record.Line; message = (Get-ShortText $record.Message 300) }
    }
  } catch { return @{ available = $true; error = (Get-ShortText $_.Exception.Message 300) } }
  return @{ available = $true; diagnostics = $diagnostics }
}

function Write-Reply($reply) {
  $writer.WriteLine($frame + (ConvertTo-Json -InputObject $reply -Depth 12 -Compress))
}

Write-Reply @{ id = 0; ok = $true; result = @{ ready = $true; version = $PSVersionTable.PSVersion.ToString() } }
while ($true) {
  $line = $reader.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  $id = $null
  try {
    $request = ConvertFrom-Json -InputObject $line
    $id = $request.id
    Write-Reply @{ id = $id; ok = $true; result = (Invoke-Parse $request) }
  } catch {
    Write-Reply @{ id = $id; ok = $false; error = (Get-ShortText $_.Exception.Message 300) }
  }
}
