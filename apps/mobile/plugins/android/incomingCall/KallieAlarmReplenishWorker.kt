package com.kallie.app

import android.content.Context
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

/**
 * Lightweight daily background WorkManager job that replenishes AlarmManager registrations
 * beyond the 20-alarm / 14-day local cap and advances recurring schedules even if the user
 * does not open the app for weeks, while pruning expired SharedPreferences ledgers.
 */
class KallieAlarmReplenishWorker(
  appContext: Context,
  workerParams: WorkerParameters
) : Worker(appContext, workerParams) {

  override fun doWork(): Result {
    return try {
      KallieScheduleAlarmReceiver.replenishUpcomingAlarmsFromAllSchedules(applicationContext)
      KallieScheduleAlarmReceiver.pruneDeliveredLedger(applicationContext)
      KallieCallStateStore.pruneOldStates(applicationContext)
      Result.success()
    } catch (_: Throwable) {
      Result.retry()
    }
  }

  companion object {
    private const val UNIQUE_WORK_NAME = "kallie_daily_alarm_replenish"

    fun ensureScheduled(context: Context) {
      try {
        val request = PeriodicWorkRequestBuilder<KallieAlarmReplenishWorker>(
          24L,
          TimeUnit.HOURS
        ).build()
        WorkManager.getInstance(context.applicationContext).enqueueUniquePeriodicWork(
          UNIQUE_WORK_NAME,
          ExistingPeriodicWorkPolicy.KEEP,
          request
        )
      } catch (_: Throwable) {
        // Safe no-op if WorkManager is unavailable in an isolated test process
      }
    }
  }
}
