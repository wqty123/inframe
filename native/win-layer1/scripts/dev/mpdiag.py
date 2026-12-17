import time
import cv2
import numpy as np

cap = cv2.VideoCapture(0, cv2.CAP_DSHOW)
cap.set(cv2.CAP_PROP_FRAME_WIDTH, 1280)
cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 720)
ok, frame = cap.read()
print('capture', ok, frame.shape if ok else None, 'brightness', round(float(frame.mean()), 1))
cap.release()

import mediapipe as mp
from mediapipe.tasks.python import vision
from mediapipe.tasks.python.core.base_options import BaseOptions
from eyetrax.gaze import _ensure_face_landmarker_task

task = _ensure_face_landmarker_task(None)
print('task model:', task)
options = vision.FaceLandmarkerOptions(
    base_options=BaseOptions(model_asset_path=str(task)),
    running_mode=vision.RunningMode.VIDEO,
    num_faces=1,
    min_face_detection_confidence=0.3,
    min_face_presence_confidence=0.3,
    min_tracking_confidence=0.3,
    output_face_blendshapes=False,
    output_facial_transformation_matrixes=False,
)
landmarker = vision.FaceLandmarker.create_from_options(options)
rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
rgb = np.ascontiguousarray(rgb)
img = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
res = landmarker.detect_for_video(img, int(time.time() * 1000))
print('faces @1280x720 conf0.3:', len(res.face_landmarks))
img2 = cv2.resize(rgb, (640, 480))
res2 = landmarker.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(img2)), int(time.time() * 1000) + 1)
print('faces @640x480:', len(res2.face_landmarks))
