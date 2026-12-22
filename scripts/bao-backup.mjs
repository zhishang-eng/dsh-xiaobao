#!/usr/bin/env node
/**
 * 小宝数据工具箱：导出 / 导入 / 恢复备份 / 清理隔离历史 / 查看备份列表。
 * 用法见 help。导入与恢复后请重启 DSH 或重载插件，让内存中的旧数据失效。
 */
import {
  cleanupHistory,
  exportData,
  importData,
  listStorage,
  restoreBackup,
} from '../lib/storage-control.mjs'

const HELP = `小宝数据工具箱（只处理关键数据；不导出 secrets.json / wecom.log / 缓存）

用法：
  node scripts/bao-backup.mjs list
  node scripts/bao-backup.mjs export [--out <备份包.json>]
  node scripts/bao-backup.mjs import <备份包.json>
  node scripts/bao-backup.mjs restore <数据项> [备份文件名 | --latest]
  node scripts/bao-backup.mjs cleanup [--keep <每类保留份数>] [--apply]

全局选项：
  --data-dir <目录>   指定数据目录（默认 ~/.dsh/storages/dsh-bao；DSH_BAO_LOCAL_STORE 单独覆盖任务文件）
  --json              输出机器可读 JSON

数据项：tasks, snoozes, digest, notified, subtasks, briefApprovals, knowledge, timeline, failureRecovery

安全说明：
  - 导入前自动保存导入前快照（pre-import/），任一项校验失败整包拒绝，中途失败回滚已写入项。
  - restore 只接受该数据项自己的 .bak-* 轮转备份；恢复前把当前主文件留为 .pre-restore-*。
  - cleanup 默认只看不删；只清理超出保留份数的 .corrupt-*、.pre-restore-* 与导入前快照。
  - 导入/恢复前请先停用 DSH 或确认没有写入；完成后重启 DSH（或重载插件）再查看。`

function parseArgs(argv) {
  const positional = []
  const flags = { json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') flags.json = true
    else if (arg === '--apply') flags.apply = true
    else if (arg === '--latest') flags.latest = true
    else if (arg === '--out' || arg === '--data-dir' || arg === '--keep') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(arg + ' 需要一个值')
      flags[arg === '--out' ? 'out' : arg === '--keep' ? 'keep' : 'dataDir'] = value
      i += 1
    } else if (arg === '--help' || arg === '-h') flags.help = true
    else if (arg.startsWith('--')) throw new Error('未知选项：' + arg)
    else positional.push(arg)
  }
  return { positional, flags }
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / 1024 / 1024).toFixed(1) + ' MB'
}

function printList(result) {
  console.log('数据目录：' + result.storageDir)
  console.log('永不导出：' + result.excluded.join('、'))
  for (const component of result.components) {
    const main = component.main === null
      ? '无主文件'
      : `${formatBytes(component.main.bytes)} · 修改于 ${component.main.mtime} · ${component.validJson ? 'JSON 可解析' : '⚠ 主文件损坏（不可解析）'}`
    console.log(`\n[${component.name}] ${component.label}`)
    console.log('  主文件：' + main)
    console.log(`  轮转备份 ${component.backups.length} 份` + (component.backups[0] ? ` · 最新 ${component.backups[0].name}` : ''))
    if (component.corrupt.length > 0) console.log(`  隔离损坏文件 ${component.corrupt.length} 份`)
    if (component.preRestore.length > 0) console.log(`  恢复前快照 ${component.preRestore.length} 份`)
    if (component.degraded !== null) console.log('  ⚠ 降级保护中：' + String(component.degraded.reason ?? ''))
    if (component.locked) console.log('  ⚠ 当前存在写锁：' + component.path + '.lock')
  }
}

function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2))
  const command = positional[0]
  if (flags.help || command === undefined || command === 'help') {
    console.log(HELP)
    return
  }
  const options = { dataDir: flags.dataDir }
  let result
  if (command === 'list') {
    result = listStorage(options)
    if (flags.json) console.log(JSON.stringify(result, null, 2))
    else printList(result)
    return
  }
  if (command === 'export') {
    result = exportData({ ...options, outFile: flags.out })
    if (flags.json) console.log(JSON.stringify(result, null, 2))
    else {
      console.log('已导出：' + result.outFile)
      console.log('包含数据项：' + (result.exported.join('、') || '（无，全部缺失）'))
      if (result.missing.length > 0) console.log('缺失（未导出）：' + result.missing.join('、'))
      if (result.invalidJson.length > 0) console.log('⚠ 以下主文件本身无法解析 JSON，备份包原样保留现场，导入时会被整包拒绝：' + result.invalidJson.join('、'))
      console.log('提示：备份包含任务、知识库、审批账本等明文数据，请妥善保管，不要提交到仓库。')
    }
    return
  }
  if (command === 'import') {
    if (typeof positional[1] !== 'string') throw new Error('import 需要备份包路径')
    result = importData({ ...options, inputFile: positional[1] })
    if (flags.json) console.log(JSON.stringify(result, null, 2))
    else {
      console.log('已导入数据项：' + result.imported.join('、'))
      console.log('导入前快照：' + result.preImportBackup)
      console.log('已清除这些数据项原来的降级标记。请重启 DSH 或重载插件后查看。')
    }
    return
  }
  if (command === 'restore') {
    if (typeof positional[1] !== 'string') throw new Error('restore 需要数据项名称')
    const backup = flags.latest ? '--latest' : positional[2]
    result = restoreBackup({ ...options, component: positional[1], backup })
    if (flags.json) console.log(JSON.stringify(result, null, 2))
    else {
      console.log(`已把 [${result.component}] 恢复自：${result.restoredFrom}`)
      if (result.preRestoreBackup !== null) console.log('恢复前的现场已保留：' + result.preRestoreBackup)
      console.log('已清除该数据项的降级标记。请重启 DSH 或重载插件后查看。')
    }
    return
  }
  if (command === 'cleanup') {
    result = cleanupHistory({ ...options, keep: flags.keep, apply: flags.apply })
    if (flags.json) console.log(JSON.stringify(result, null, 2))
    else {
      console.log(result.dryRun ? '预览模式（未删除任何文件）；加 --apply 才真正清理。' : '清理完成。')
      console.log('每种每类保留最新 ' + result.keep + ' 份。')
      if (result.wouldDelete.length === 0) console.log('没有需要清理的历史隔离文件。')
      else console.log((result.dryRun ? '将删除：\n  ' : '已删除：\n  ') + result.wouldDelete.join('\n  '))
      console.log('永不触碰：' + result.protected.join('、'))
    }
    return
  }
  throw new Error('未知命令：' + command + '（运行 node scripts/bao-backup.mjs help 查看用法）')
}

try {
  main()
} catch (error) {
  console.error('失败：' + (error instanceof Error ? error.message : String(error)))
  process.exitCode = 1
}
