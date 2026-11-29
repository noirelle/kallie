package com.kallie.app

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.lang.ref.WeakReference

/**
 * Ref-counted React Native HeadlessJsTask keepalive manager.
 *
 * React Native Android's JavaTimerManager pauses all JS setTimeout/setInterval timers
 * inside onHostPause() whenever HeadlessJsTaskContext.hasActiveTasks() is false.
 * Holding an active HeadlessJsTask while an ongoing voice call or cross-app chat
 * automation runs keeps Choreographer TIMERS_EVENTS alive while another app is foreground.
 */
object KallieHeadlessKeepAlive {
  const val TASK_KEY = "KallieBackgroundKeepAlive"
  const val EVENT_STOP = "KallieBackgroundKeepAliveStop"

  private val lock = Any()
  private val activeOwners = LinkedHashSet<String>()

  @Volatile
  private var reactContextRef: WeakReference<ReactApplicationContext>? = null

  private var activeTaskId: Int? = null
  private var activeSessionToken: Int = 0
  private var startPending: Boolean = false

  fun bindReactContext(context: ReactApplicationContext) {
    synchronized(lock) {
      reactContextRef = WeakReference(context)
      if (activeOwners.isNotEmpty() && activeTaskId == null && !startPending) {
        startPending = true
        scheduleStartLocked(context)
      }
    }
  }

  fun unbindReactContext(context: ReactApplicationContext) {
    synchronized(lock) {
      if (reactContextRef?.get() === context) {
        activeOwners.clear()
        val taskId = activeTaskId
        activeTaskId = null
        startPending = false
        reactContextRef = null
        if (taskId != null) {
          scheduleFinish(context, taskId, activeSessionToken)
        }
      }
    }
  }

  fun acquire(owner: String) {
    if (owner.isBlank()) return
    synchronized(lock) {
      activeOwners.add(owner)
      if (activeTaskId != null || startPending) return
      val ctx = reactContextRef?.get() ?: return
      if (!ctx.hasActiveReactInstance()) return
      startPending = true
      scheduleStartLocked(ctx)
    }
  }

  fun release(owner: String) {
    if (owner.isBlank()) return
    synchronized(lock) {
      activeOwners.remove(owner)
      if (activeOwners.isNotEmpty()) return
      startPending = false
      val taskId = activeTaskId
      activeTaskId = null
      val token = activeSessionToken
      val ctx = reactContextRef?.get()
      if (taskId != null && ctx != null) {
        scheduleFinish(ctx, taskId, token)
      }
    }
  }

  fun releaseAll() {
    synchronized(lock) {
      activeOwners.clear()
      startPending = false
      val taskId = activeTaskId
      activeTaskId = null
      val token = activeSessionToken
      val ctx = reactContextRef?.get()
      if (taskId != null && ctx != null) {
        scheduleFinish(ctx, taskId, token)
      }
    }
  }

  private fun scheduleStartLocked(ctx: ReactApplicationContext) {
    val token = ++activeSessionToken
    UiThreadUtil.runOnUiThread {
      synchronized(lock) {
        if (activeOwners.isEmpty() || activeTaskId != null || token != activeSessionToken) {
          startPending = false
          return@runOnUiThread
        }
        if (!ctx.hasActiveReactInstance()) {
          startPending = false
          return@runOnUiThread
        }
        try {
          val data = Arguments.createMap().apply {
            putInt("sessionToken", token)
          }
          val config = HeadlessJsTaskConfig(
            TASK_KEY,
            data,
            0L,
            true
          )
          val taskContext = HeadlessJsTaskContext.getInstance(ctx)
          activeTaskId = taskContext.startTask(config)
        } catch (_: Throwable) {
          activeTaskId = null
        } finally {
          startPending = false
        }
      }
    }
  }

  private fun scheduleFinish(ctx: ReactApplicationContext, taskId: Int, token: Int) {
    UiThreadUtil.runOnUiThread {
      try {
        if (ctx.hasActiveReactInstance()) {
          val payload = Arguments.createMap().apply {
            putInt("sessionToken", token)
          }
          ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit(EVENT_STOP, payload)
        }
      } catch (_: Throwable) {
        // Ignore teardown emit races
      }
      try {
        val taskContext = HeadlessJsTaskContext.getInstance(ctx)
        if (taskContext.isTaskRunning(taskId)) {
          taskContext.finishTask(taskId)
        }
      } catch (_: Throwable) {
        // Ignore if context already destroyed
      }
    }
  }
}
