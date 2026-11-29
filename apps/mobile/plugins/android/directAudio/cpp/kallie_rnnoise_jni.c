#include <jni.h>
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "rnnoise.h"

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

#define RNNOISE_FRAME_SIZE 480
#define MAX_IN_SAMPLES 1920

typedef struct {
  float b0, b1, b2, a1, a2;
  float z1, z2;
} BiquadLpf;

static void biquad_lpf_init(BiquadLpf *f, float sample_rate, float cutoff_hz) {
  double w0 = 2.0 * M_PI * (double)cutoff_hz / (double)sample_rate;
  double cos_w0 = cos(w0);
  double sin_w0 = sin(w0);
  double alpha = sin_w0 / sqrt(2.0); /* Q = 0.7071 Butterworth */
  double a0 = 1.0 + alpha;
  f->b0 = (float)(((1.0 - cos_w0) * 0.5) / a0);
  f->b1 = (float)((1.0 - cos_w0) / a0);
  f->b2 = (float)(((1.0 - cos_w0) * 0.5) / a0);
  f->a1 = (float)((-2.0 * cos_w0) / a0);
  f->a2 = (float)((1.0 - alpha) / a0);
  f->z1 = 0.0f;
  f->z2 = 0.0f;
}

static inline float biquad_step(BiquadLpf *f, float x) {
  float y = f->b0 * x + f->z1;
  f->z1 = f->b1 * x - f->a1 * y + f->z2;
  f->z2 = f->b2 * x - f->a2 * y;
  return y;
}

typedef struct {
  DenoiseState *st;
  RNNModel *model;
  void *weights_copy;
  int sample_rate;
  int ratio; /* 3 for 16kHz->48kHz, 2 for 24kHz->48kHz, 1 for 48kHz */
  float prev_in_sample;
  BiquadLpf up_lpf;
  BiquadLpf down_lpf;
  /* Pre-allocated scratch buffers: zero heap allocation on audio thread */
  uint8_t byte_buf[MAX_IN_SAMPLES * 2];
  float in48[RNNOISE_FRAME_SIZE];
  float out48[RNNOISE_FRAME_SIZE];
} KallieRnnoiseHandle;

static inline int16_t clamp_pcm16(float v) {
  if (v > 32767.0f) return 32767;
  if (v < -32768.0f) return -32768;
  return (int16_t)lrintf(v);
}

JNIEXPORT jlong JNICALL
Java_com_kallie_app_KallieRnnoiseEngine_nativeCreate(
    JNIEnv *env,
    jclass clazz,
    jint sample_rate,
    jbyteArray weights_blob) {
  (void)clazz;
  if (weights_blob == NULL) return 0;
  jsize blob_len = (*env)->GetArrayLength(env, weights_blob);
  if (blob_len <= 64) return 0;

  int ratio = 1;
  float cutoff = 20000.0f;
  if (sample_rate == 16000) {
    ratio = 3;
    cutoff = 7200.0f;
  } else if (sample_rate == 24000) {
    ratio = 2;
    cutoff = 10800.0f;
  } else if (sample_rate == 48000) {
    ratio = 1;
    cutoff = 20000.0f;
  } else {
    return 0;
  }

  KallieRnnoiseHandle *h = (KallieRnnoiseHandle *)calloc(1, sizeof(KallieRnnoiseHandle));
  if (h == NULL) return 0;

  h->weights_copy = malloc((size_t)blob_len);
  if (h->weights_copy == NULL) {
    free(h);
    return 0;
  }
  (*env)->GetByteArrayRegion(env, weights_blob, 0, blob_len, (jbyte *)h->weights_copy);

  h->model = rnnoise_model_from_buffer(h->weights_copy, (int)blob_len);
  if (h->model == NULL) {
    free(h->weights_copy);
    free(h);
    return 0;
  }

  h->st = rnnoise_create(h->model);
  if (h->st == NULL) {
    rnnoise_model_free(h->model);
    free(h->weights_copy);
    free(h);
    return 0;
  }

  h->sample_rate = sample_rate;
  h->ratio = ratio;
  h->prev_in_sample = 0.0f;
  biquad_lpf_init(&h->up_lpf, 48000.0f, cutoff);
  biquad_lpf_init(&h->down_lpf, 48000.0f, cutoff);

  return (jlong)(uintptr_t)h;
}

JNIEXPORT jfloat JNICALL
Java_com_kallie_app_KallieRnnoiseEngine_nativeProcessPcm16(
    JNIEnv *env,
    jclass clazz,
    jlong handle_ptr,
    jbyteArray src_arr,
    jbyteArray dst_arr,
    jint byte_length) {
  (void)clazz;
  if (handle_ptr == 0 || src_arr == NULL || dst_arr == NULL || byte_length <= 0) {
    return -1.0f;
  }
  KallieRnnoiseHandle *h = (KallieRnnoiseHandle *)(uintptr_t)handle_ptr;
  int total_in_samples = byte_length / 2;
  if (total_in_samples <= 0 || total_in_samples > MAX_IN_SAMPLES) {
    return -1.0f;
  }

  int step_in_samples = RNNOISE_FRAME_SIZE / h->ratio; /* 160 @ 16kHz, 240 @ 24kHz, 480 @ 48kHz */
  if (total_in_samples % step_in_samples != 0) {
    return -1.0f;
  }

  (*env)->GetByteArrayRegion(env, src_arr, 0, byte_length, (jbyte *)h->byte_buf);

  int frames = total_in_samples / step_in_samples;
  float max_vad = 0.0f;
  int ratio = h->ratio;

  for (int f = 0; f < frames; f++) {
    int base_in = f * step_in_samples;

    /* 1. Upsample PCM16 (range -32768..32767) -> 48kHz 480 samples with anti-imaging LPF */
    if (ratio == 1) {
      for (int i = 0; i < RNNOISE_FRAME_SIZE; i++) {
        int bi = (base_in + i) * 2;
        int16_t s = (int16_t)((h->byte_buf[bi + 1] << 8) | h->byte_buf[bi]);
        h->in48[i] = (float)s;
      }
    } else if (ratio == 2) {
      for (int i = 0; i < step_in_samples; i++) {
        int bi = (base_in + i) * 2;
        float cur = (float)(int16_t)((h->byte_buf[bi + 1] << 8) | h->byte_buf[bi]);
        float mid = 0.5f * (h->prev_in_sample + cur);
        h->in48[i * 2] = biquad_step(&h->up_lpf, mid);
        h->in48[i * 2 + 1] = biquad_step(&h->up_lpf, cur);
        h->prev_in_sample = cur;
      }
    } else {
      /* ratio == 3 (16kHz -> 48kHz) */
      for (int i = 0; i < step_in_samples; i++) {
        int bi = (base_in + i) * 2;
        float cur = (float)(int16_t)((h->byte_buf[bi + 1] << 8) | h->byte_buf[bi]);
        float p = h->prev_in_sample;
        float s0 = p + (cur - p) * (1.0f / 3.0f);
        float s1 = p + (cur - p) * (2.0f / 3.0f);
        h->in48[i * 3] = biquad_step(&h->up_lpf, s0);
        h->in48[i * 3 + 1] = biquad_step(&h->up_lpf, s1);
        h->in48[i * 3 + 2] = biquad_step(&h->up_lpf, cur);
        h->prev_in_sample = cur;
      }
    }

    /* 2. Neural noise suppression + VAD probability */
    float vad = rnnoise_process_frame(h->st, h->out48, h->in48);
    if (vad > max_vad) max_vad = vad;

    /* 3. Anti-aliasing LPF + downsample back to capture sample rate */
    if (ratio == 1) {
      for (int i = 0; i < RNNOISE_FRAME_SIZE; i++) {
        int16_t out_s = clamp_pcm16(h->out48[i]);
        int bi = (base_in + i) * 2;
        h->byte_buf[bi] = (uint8_t)(out_s & 0xFF);
        h->byte_buf[bi + 1] = (uint8_t)((out_s >> 8) & 0xFF);
      }
    } else {
      for (int i = 0; i < step_in_samples; i++) {
        float filtered = 0.0f;
        for (int r = 0; r < ratio; r++) {
          filtered = biquad_step(&h->down_lpf, h->out48[i * ratio + r]);
        }
        int16_t out_s = clamp_pcm16(filtered);
        int bi = (base_in + i) * 2;
        h->byte_buf[bi] = (uint8_t)(out_s & 0xFF);
        h->byte_buf[bi + 1] = (uint8_t)((out_s >> 8) & 0xFF);
      }
    }
  }

  (*env)->SetByteArrayRegion(env, dst_arr, 0, byte_length, (const jbyte *)h->byte_buf);
  return max_vad;
}

JNIEXPORT void JNICALL
Java_com_kallie_app_KallieRnnoiseEngine_nativeDestroy(
    JNIEnv *env,
    jclass clazz,
    jlong handle_ptr) {
  (void)env;
  (void)clazz;
  if (handle_ptr == 0) return;
  KallieRnnoiseHandle *h = (KallieRnnoiseHandle *)(uintptr_t)handle_ptr;
  if (h->st != NULL) rnnoise_destroy(h->st);
  if (h->model != NULL) rnnoise_model_free(h->model);
  if (h->weights_copy != NULL) free(h->weights_copy);
  free(h);
}
