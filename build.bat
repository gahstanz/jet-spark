@echo off
rem Builds the Jet Spark desktop app into dist\Jet Spark\ and zips it as dist\JetSpark-windows.zip.
rem Needs Python 3.10+ on the build machine only. Users of the build don't need Python.
setlocal
cd /d "%~dp0"

if not exist .venv-build\Scripts\python.exe (
  echo Creating build environment...
  python -m venv .venv-build || goto :fail
)
set PY=.venv-build\Scripts\python.exe

echo Installing requirements...
%PY% -m pip install --quiet --upgrade pip || goto :fail
%PY% -m pip install --quiet -r requirements-build.txt || goto :fail

echo Building...
%PY% -m PyInstaller --noconfirm --clean --log-level WARN ^
  --name "Jet Spark" --windowed --icon "%CD%\assets\jetspark.ico" --specpath build ^
  --add-data "%CD%\static;static" ^
  --hidden-import psycopg2 --hidden-import pymysql ^
  --collect-submodules sqlalchemy.dialects ^
  --collect-submodules waitress ^
  desktop.py || goto :fail

echo Zipping...
powershell -NoProfile -Command "Compress-Archive -Force -Path 'dist\Jet Spark' -DestinationPath 'dist\JetSpark-windows.zip'" || goto :fail

echo.
echo Done: dist\Jet Spark\Jet Spark.exe
echo Share: dist\JetSpark-windows.zip
exit /b 0

:fail
echo.
echo Build failed.
exit /b 1
