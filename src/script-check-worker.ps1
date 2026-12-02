# Wingman PowerShell parse worker (Windows PowerShell 5.1).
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
# loaded changes nothing).
function Get-ImportedCommandInfo($info) {
  $module = $info.Module
  if (-not $module -or -not $module.Path) { return $info }
  $path = [IO.Path]::GetFullPath($module.Path)
  if (-not ($trustedModuleRoots | Where-Object { $path.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) })) { return $info }
  try { Import-Module -Name $path -ErrorAction Stop } catch { return $info }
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

function Test-Ps7Error($parseError) {
  $text = [string]$parseError.Extent.Text
  if ($parseError.ErrorId -eq 'InvalidEndOfLine' -and ($text -eq '&&' -or $text -eq '||')) { return $true }
  if ($parseError.ErrorId -eq 'UnexpectedToken' -and ($text -eq '??' -or $text -eq '??=' -or $text -eq '?' -or $text.StartsWith('?.') -or $text.StartsWith('?['))) { return $true }
  return $false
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

# Code that may run before the statements above it, or where the script's
# functions do not exist: a trap (it serves its whole scope), a class or a
# configuration (defined before the script starts), a workflow, and a block
# given to a command with a -Parallel parameter (other runspaces).
function Test-OutsideOwnFunctions($node) {
  for ($parent = $node.Parent; $parent; $parent = $parent.Parent) {
    if ($parent -is [System.Management.Automation.Language.TrapStatementAst] -or $parent -is [System.Management.Automation.Language.TypeDefinitionAst] -or
      $parent -is [System.Management.Automation.Language.ConfigurationDefinitionAst]) { return $true }
    if ($parent -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $parent.IsWorkflow) { return $true }
    if ($parent -is [System.Management.Automation.Language.CommandAst]) {
      foreach ($element in $parent.CommandElements) {
        if ($element -is [System.Management.Automation.Language.CommandParameterAst] -and $element.ParameterName -match '^pa') { return $true }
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
      if (-not $isBlock) { $dynamic += , @{ kind = 'call-operator'; line = $entry.line; text = $entry.name; variable = $isVariable } }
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
      if ($lower -eq 'powershell' -or $lower -eq 'powershell.exe' -or $lower -eq 'pwsh' -or $lower -eq 'pwsh.exe') {
        for ($i = 1; $i -lt $command.CommandElements.Count; $i++) {
          $element = $command.CommandElements[$i]
          if ($element -is [System.Management.Automation.Language.CommandParameterAst] -and $element.ParameterName.Length -ge 1 -and 'file'.StartsWith($element.ParameterName.ToLowerInvariant())) {
            $target = if ($element.Argument) { $element.Argument } elseif ($i + 1 -lt $command.CommandElements.Count) { $command.CommandElements[$i + 1] } else { $null }
            if ($target -is [System.Management.Automation.Language.StringConstantExpressionAst]) { $scripts += , @{ path = $target.Value; dotSourced = $false; via = '-File'; line = $entry.line } }
            break
          }
        }
      }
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
    errors = $errorList; commands = $commands; functions = $functions; scripts = $scripts; modules = $modules
    dynamic = $dynamic; types = $types; requires = $requires; truncated = $truncated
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
