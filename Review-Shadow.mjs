import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildShadowPlan } from './automation-engine.mjs'

const root = dirname(fileURLToPath(import.meta.url))
const date = process.argv[2] ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date())
if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) throw new Error('Provide a valid YYYY-MM-DD report date')
const report = JSON.parse(readFileSync(join(root, 'outputs', `daily-${date}.json`), 'utf8'))
if (report.asOf !== date) throw new Error('Report date mismatch')
const config = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'))
const plan = buildShadowPlan(report, config, { paused: existsSync(join(root, 'PAUSE-AUTOMATION')) || existsSync(join(root, 'PAUSE')) })
const path = join(root, 'outputs', `shadow-${date}.json`), temp = path + '.' + process.pid + '.tmp'
writeFileSync(temp, JSON.stringify(plan, null, 2), 'utf8')
renameSync(temp, path)
console.log(JSON.stringify({ date, status: plan.status, mode: plan.mode, reviewed: plan.reviewed, withheld: plan.withheld, selected: plan.selections.length, productionWrites: false, output: path }))
