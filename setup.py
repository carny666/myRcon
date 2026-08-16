from setuptools import setup, find_packages

setup(
    name="myRcon",
    version="1.0.0",
    description="Valve Source Engine RCON client",
    packages=find_packages(exclude=["tests*"]),
    python_requires=">=3.9",
)
