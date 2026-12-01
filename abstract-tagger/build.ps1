# 打包脚本：生成 annotations-notes-viewer.xpi
# 兼容 PowerShell 5.1；使用 .NET ZipArchive API，zip 条目固定使用正斜杠
# 排除：build.ps1、README.md、*.xpi

$ErrorActionPreference = "Stop"

$pluginDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$pluginName = Split-Path -Leaf $pluginDir
$xpiPath = Join-Path $pluginDir ($pluginName + ".xpi")

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

# 需要排除的文件（按文件名）
$excludeNames = @("build.ps1", "README.md")

if (Test-Path $xpiPath) {
	Remove-Item $xpiPath -Force
}

Write-Host "正在打包 $pluginName ..."

$fileStream = [System.IO.File]::Create($xpiPath)
try {
	$zip = New-Object System.IO.Compression.ZipArchive($fileStream, [System.IO.Compression.ZipArchiveMode]::Create)
	try {
		# 收集待打包文件
		$files = Get-ChildItem -Path $pluginDir -Recurse -File | Where-Object {
			($excludeNames -notcontains $_.Name) -and ($_.Extension -ne ".xpi")
		}

		# manifest.json 必须是 zip 第一个条目
		$files = @($files | Sort-Object FullName) | Sort-Object { if ($_.Name -eq "manifest.json") { 0 } else { 1 } }

		foreach ($file in $files) {
			# 相对路径，强制正斜杠
			$rel = $file.FullName.Substring($pluginDir.Length + 1).Replace("\", "/")

			$entry = $zip.CreateEntry($rel, [System.IO.Compression.CompressionLevel]::Optimal)
			$entryStream = $entry.Open()
			try {
				$srcStream = [System.IO.File]::OpenRead($file.FullName)
				try {
					$srcStream.CopyTo($entryStream)
				}
				finally {
					$srcStream.Dispose()
				}
			}
			finally {
				$entryStream.Dispose()
			}
			Write-Host ("  + " + $rel)
		}
	}
	finally {
		$zip.Dispose()
	}
}
finally {
	$fileStream.Dispose()
}

Write-Host ""
Write-Host ("已生成: " + $xpiPath)
Write-Host ("大小: {0:N1} KB" -f ((Get-Item $xpiPath).Length / 1KB))
